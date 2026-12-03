import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type WebuiRequest, type WebuiResponse } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';

describe('Persona Memory 2.0 management API', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-memory-api-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => { db.close(); });
    const personas = createPersonaStore(db);
    personas.create({ id: 'alice', name: 'Alice', body: 'Alice persona' });
    personas.create({ id: 'bob', name: 'Bob', body: 'Bob persona' });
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
    async function request(route: string, req: WebuiRequest = {}) {
      let status = 200;
      let body: unknown;
      const result = await routes.get(route)!(req, {
        writeHead(code) { status = code; },
        end(chunk) { body = JSON.parse(String(chunk)); },
      });
      return { status, body: body ?? result };
    }
    return { db, personas, request };
  }

  it('defaults to shared, saves isolation mode, returns it, and preserves omitted mode on edits', async () => {
    const { personas, request } = await setup();
    expect(personas.get('alice')?.memoryMode).toBe('shared');
    expect(await request('POST /personas', { body: {
      id: 'charlie', name: 'Charlie', body: 'Charlie persona', memoryMode: 'persona',
    } })).toMatchObject({ status: 200, body: { ok: true, persona: { memoryMode: 'persona' } } });
    expect(await request('PUT /personas', { body: { id: 'charlie',
      name: 'Charlie edited', body: 'Updated persona',
    } })).toMatchObject({ body: { persona: { memoryMode: 'persona' } } });
    expect(await request('GET /personas')).toMatchObject({ body: {
      personas: expect.arrayContaining([expect.objectContaining({ id: 'charlie', memoryMode: 'persona' })]),
    } });
    expect(await request('PUT /personas', { body: { id: 'charlie',
      name: 'Charlie', body: 'Updated persona', memoryMode: 'shared',
    } })).toMatchObject({ body: { persona: { memoryMode: 'shared' } } });
  });

  it.each(['other', '', null, true, 1, {}])('rejects invalid memoryMode %j before writing', async (memoryMode) => {
    const { personas, request } = await setup();
    const original = personas.get('alice');
    for (const route of ['POST /personas', 'PUT /personas']) {
      expect(await request(route, { params: { id: 'alice' }, body: {
        id: 'alice', name: 'Changed', body: 'Changed', memoryMode,
      } })).toMatchObject({ status: 400, body: { ok: false } });
    }
    expect(personas.get('alice')).toEqual(original);
  });

  it('requires an existing persona ID for PUT', async () => {
    const { personas, request } = await setup();
    expect(await request('PUT /personas', { body: { name: 'Unknown', body: 'Unknown persona' } }))
      .toMatchObject({ status: 400 });
    expect(await request('PUT /personas', { body: { id: 'missing', name: 'Unknown', body: 'Unknown persona' } }))
      .toMatchObject({ status: 404 });
    expect(personas.get('missing')).toBeUndefined();
  });

  it('lists, adds and soft deletes only the selected persona self-memory', async () => {
    const { db, personas, request } = await setup();
    const added = await request('POST /personas/:id/memories', {
      params: { id: 'alice' }, body: { content: ' I enjoy painting. ', subjectKey: ' preference ' },
    });
    expect(added).toMatchObject({ status: 200, body: { ok: true, memory: {
      content: 'I enjoy painting.', subjectKey: 'preference', scopeKey: 'persona:alice',
    } } });
    const memory = personas.listSelfMemories('alice')[0]!;
    expect(await request('GET /personas/:id/memories', { params: { id: 'alice' } }))
      .toMatchObject({ body: { ok: true, memories: [expect.objectContaining({ id: memory.id })] } });
    expect(await request('GET /personas/:id/memories', { params: { id: 'bob' } }))
      .toMatchObject({ body: { memories: [] } });
    expect(await request('DELETE /personas/:id/memories/:atomId', { params: { id: 'bob', atomId: memory.id } }))
      .toMatchObject({ status: 404 });
    expect(personas.listSelfMemories('alice')).toHaveLength(1);
    expect(await request('DELETE /personas/:id/memories/:atomId', { params: { id: 'alice', atomId: memory.id } }))
      .toMatchObject({ status: 200, body: { ok: true } });
    expect(personas.listSelfMemories('alice')).toEqual([]);
    expect(db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(memory.id)).toEqual({ is_active: 0 });
    expect(await request('DELETE /personas/:id/memories/:atomId', { params: { id: 'alice', atomId: memory.id } }))
      .toMatchObject({ status: 404 });
  });

  it.each([
    {}, { content: '' }, { content: ' ' }, { content: 1 }, { content: 'a'.repeat(501) },
    { content: 'line\nbreak' }, { content: 'nul\u0000' }, { content: 'delete\u007f' }, { content: 'control\u0085' },
    { content: 'valid', subjectKey: 1 }, { content: 'valid', subjectKey: '' },
    { content: 'valid', subjectKey: 'a'.repeat(129) }, { content: 'valid', subjectKey: '\u0001' },
    { content: 'hidden\u202etext' },
    { content: '用户邮箱 someone@example.com' }, { content: '用户 QQ号是 12345678' },
    { content: 'hidden\u200btext' },
  ])('rejects malformed self-memory input %j', async (body) => {
    const { personas, request } = await setup();
    expect(await request('POST /personas/:id/memories', { params: { id: 'alice' }, body }))
      .toMatchObject({ status: 400, body: { ok: false } });
    expect(personas.listSelfMemories('alice')).toEqual([]);
  });

  it('accepts the maximum content length and an omitted subject key', async () => {
    const { request } = await setup();
    expect(await request('POST /personas/:id/memories', { params: { id: 'alice' }, body: { content: '字'.repeat(500) } }))
      .toMatchObject({ status: 200, body: { ok: true } });
  });

  it('counts supplementary Unicode characters as one character each', async () => {
    const { request } = await setup();
    expect(await request('POST /personas/:id/memories', { params: { id: 'alice' }, body: { content: '😀'.repeat(500) } }))
      .toMatchObject({ status: 200, body: { ok: true } });
    expect(await request('POST /personas/:id/memories', { params: { id: 'alice' }, body: { content: '😀'.repeat(501) } }))
      .toMatchObject({ status: 400, body: { ok: false } });
  });

  it.each(['GET /personas/:id/memories', 'POST /personas/:id/memories', 'DELETE /personas/:id/memories/:atomId'])(
    'rejects malformed and missing personas for %s', async (route) => {
      const { request } = await setup();
      for (const id of ['', '../alice', 'alice.other', 'a'.repeat(65)]) {
        expect(await request(route, { params: { id, atomId: 'missing' }, body: { content: 'valid' } }))
          .toMatchObject({ status: 400 });
      }
      expect(await request(route, { params: { id: 'missing', atomId: 'missing' }, body: { content: 'valid' } }))
        .toMatchObject({ status: 404 });
    },
  );

  it('rejects malformed atom IDs and refuses to delete a conversation atom', async () => {
    const { db, request } = await setup();
    for (const atomId of ['', '../atom', '\u0000', 'a'.repeat(129)]) {
      expect(await request('DELETE /personas/:id/memories/:atomId', { params: { id: 'alice', atomId } }))
        .toMatchObject({ status: 400 });
    }
    db.prepare(`INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, is_active, created_at)
      VALUES ('conversation-atom', 'claim', 'qq:private:secret', 'private', 'Private user fact', 'private-fact', 1, ?)`).run(Date.now());
    expect(await request('DELETE /personas/:id/memories/:atomId', { params: { id: 'alice', atomId: 'conversation-atom' } }))
      .toMatchObject({ status: 404 });
    expect(db.prepare("SELECT is_active FROM atoms WHERE id = 'conversation-atom'").get()).toEqual({ is_active: 1 });
  });
});
