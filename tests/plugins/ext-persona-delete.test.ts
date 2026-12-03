import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context, type WebuiRequest, type WebuiResponse } from '../../src/contracts.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';

describe('人格删除路由', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-delete-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    const personas = createPersonaStore(db);
    personas.create({ id: 'kenshio', name: '默认', body: '默认' });
    personas.create({ id: 'custom', name: '自定义', body: '正文' });
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas } as never);
    const routes = new Map<string, (req: WebuiRequest, res: WebuiResponse) => unknown>();
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res: WebuiResponse) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    cleanups.push(() => ctx.root.fiber.dispose());
    const call = async (route: string, req: WebuiRequest) => {
      let status = 200;
      let body: unknown;
      const result = await routes.get(route)!(req, {
        writeHead(code) { status = code; },
        end(chunk) { body = JSON.parse(String(chunk)); },
      });
      return { status, body: body ?? result };
    };
    return { db, personas, routes, call, remove: (req: WebuiRequest) => call('DELETE /personas/:id', req) };
  }

  it('默认人格返回 409，空 ID 返回 400，不存在人格返回 404', async () => {
    const { remove } = await setup();
    expect(await remove({ params: { id: 'kenshio' }, query: { force: '1' } })).toMatchObject({ status: 409, body: { ok: false, code: 'default_persona', error: expect.any(String) } });
    expect(await remove({ params: {} })).toMatchObject({ status: 400, body: { code: 'invalid_id' } });
    expect(await remove({ params: { id: 'missing' } })).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });

  it('列出并切换全局默认，切换后可以删除栞汐', async () => {
    const { call, remove } = await setup();
    const route = 'POST /personas/:id/default';
    expect(await call(route, { params: { id: 'not/valid' } })).toMatchObject({ status: 400 });
    expect(await call(route, { params: { id: 'missing' } })).toMatchObject({ status: 404 });
    expect(await call(route, { params: { id: 'custom' } })).toMatchObject({
      status: 200, body: { ok: true, defaultPersonaId: 'custom', persona: { isDefault: true } },
    });
    expect(await call('GET /personas', {})).toMatchObject({ body: {
      defaultPersonaId: 'custom', personas: expect.arrayContaining([
        expect.objectContaining({ id: 'kenshio', isDefault: false }),
        expect.objectContaining({ id: 'custom', isDefault: true }),
      ]),
    } });
    expect(await remove({ params: { id: 'kenshio' } })).toMatchObject({ status: 200 });
    expect(await remove({ params: { id: 'custom' }, query: { force: '1' } })).toMatchObject({ status: 409 });
  });

  it('列出 SQLite 中的会话绑定，解绑时验证 ID 并且只移除指定的绑定', async () => {
    const { personas, call } = await setup();
    personas.bindSession('qq:group:1', 'custom');
    personas.bindSession('qq:group:2', 'custom');
    personas.bindSession('group:3', 'custom');
    expect(await call('GET /personas', {})).toMatchObject({ body: { bindings: expect.arrayContaining([
      { scopeKey: 'qq:group:1', personaId: 'custom', boundAt: expect.any(Number) },
      { scopeKey: 'group:3', personaId: 'custom', boundAt: expect.any(Number) },
    ]) } });

    const route = 'POST /personas/unbind';
    const scopeKey = 'qq:group:1';
    expect(await call(route, { body: { scopeKey: 'persona:custom', personaId: 'custom' } })).toMatchObject({ status: 400 });
    expect(await call(route, { body: { scopeKey } })).toMatchObject({ status: 400 });
    personas.bindSession(scopeKey, 'kenshio');
    expect(await call(route, { body: { scopeKey, personaId: 'custom' } })).toMatchObject({ status: 404 });
    expect(personas.personaForSession(scopeKey)?.id).toBe('kenshio');
    expect(await call(route, { body: { scopeKey, personaId: 'kenshio' } })).toMatchObject({ status: 200, body: { ok: true, scopeKey } });
    expect(await call(route, { body: { scopeKey: 'group:3', personaId: 'custom' } })).toMatchObject({ status: 200 });
    expect(personas.personaForSession(scopeKey)).toBeUndefined();
    expect(personas.personaForSession('qq:group:2')?.id).toBe('custom');
  });

  it('绑定会话默认返回 409 与受影响数量', async () => {
    const { personas, remove } = await setup();
    personas.bindSession('qq:group:1', 'custom');
    personas.bindSession('qq:private:2', 'custom');
    expect(await remove({ params: { id: 'custom' } })).toMatchObject({ status: 409, body: { ok: false, code: 'bound_sessions', affectedSessions: 2 } });
    expect(personas.get('custom')).toBeDefined();
  });

  it.each([{ query: { force: '1' } }, { body: { force: true } }])('显式强制解绑后删除：%j', async (force) => {
    const { personas, routes, remove } = await setup();
    await routes.get('POST /personas/bind')!({ body: { personaId: 'custom', scopeKey: 'qq:group:1' } }, {});
    personas.proposeEvolution({ personaId: 'custom', proposedBody: '演化正文' });
    expect(await remove({ params: { id: 'custom' }, ...force })).toMatchObject({ status: 200, body: { ok: true, affectedSessions: 1, deletedEvolutions: 1 } });
    expect(personas.personaForSession('qq:group:1')).toBeUndefined();
    expect(personas.get('custom')).toBeUndefined();
    expect(await routes.get('GET /personas')!({}, {})).toMatchObject({ bindings: [] });
  });

  it('无绑定时可直接删除', async () => {
    const { remove } = await setup();
    expect(await remove({ params: { id: 'custom' } })).toMatchObject({ status: 200, body: { ok: true, affectedSessions: 0 } });
  });

  it.each([{ query: { force: 'true' } }, { body: { force: 'true' } }])('拒绝非显式 force：%j', async (force) => {
    const { personas, remove } = await setup();
    expect(await remove({ params: { id: 'custom' }, ...force })).toMatchObject({ status: 400, body: { ok: false } });
    expect(personas.get('custom')).toBeDefined();
  });

  it('无法枚举会话时返回 500 并保留人格', async () => {
    const { db, personas, remove } = await setup();
    db.exec('DROP TABLE persona_sessions');
    expect(await remove({ params: { id: 'custom' }, query: { force: '1' } })).toMatchObject({ status: 500, body: { ok: false } });
    expect(personas.get('custom')).toBeDefined();
  });
});
