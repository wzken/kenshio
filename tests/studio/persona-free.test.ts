import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as lifecycle from '../../src/plugins/lifecycle.ts';
import * as models from '../../src/plugins/llm-router/index.ts';
import * as webui from '../../src/plugins/webui/index.ts';
import * as manager from '../../src/plugins/webui/plugin-manager.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import * as memory from '../../src/plugins/memory-system.ts';
import * as conversation from '../../src/plugins/conversation-core.ts';
import { PERSONA_ROUTES } from '../../src/studio/persona-api.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';
import * as learn from '../../plugins/ext-persona-learn/index.ts';
import * as evolve from '../../plugins/ext-persona-evolve/index.ts';

const endpoint = '/api/cognitive/personas';
const legacy = '/api/ext/ext-persona-evolve/personas';

describe('常驻人格管理', () => {
  it('只有会话插件持有人格路由，读请求必须登录，写请求额外要求同源', () => {
    for (const route of PERSONA_ROUTES) {
      expect(conversation.studioRoutes).toContain(route);
      expect(memory.studioRoutes).not.toContain(route);
      expect(route.auth).toBe('session');
      expect(route.csrf).toBe(route.method === 'GET' ? 'none' : 'same-origin');
    }
  });

  it.each(['off', 'full'] as const)('没有长期提供者时账本模式 %s 不注册采样、学习或演化', async mode => {
    const ctx = new Context();
    const db = openLedgerDb();
    try {
      await ctx.plugin(pipeline);
      ctx.provide('cognitive', createCognitiveLedger(db, () => mode));
      await ctx.plugin(learn);
      await ctx.plugin(evolve);
      expect(ctx.pipeline.listTools().filter(tool => tool.name.startsWith('persona_'))).toEqual([]);
    } finally {
      await ctx.root.fiber.dispose();
      db.close();
    }
  });

  it('通过真实鉴权和同源校验；关闭、只读和热卸载不影响管理，也不能绕过写入限制', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-free-'));
    const dataDir = path.join(rootDir, 'data');
    const ctx = new Context();
    try {
      fs.mkdirSync(dataDir);
      await ctx.plugin(lifecycle, { dataDir, safeMode: true, registerSignalHandlers: false });
      await ctx.plugin(pipeline);
      await ctx.plugin(storage, { dataDir });
      await ctx.plugin(models, { dataDir });
      await ctx.plugin(manager, { rootDir, dataDir });
      let port = 0;
      const password = 'persona-http-test';
      await ctx.plugin(webui, {
        rootDir, dataDir, host: '127.0.0.1', port: 0, password, onListening: value => { port = value; },
        reservedApiRoutes: [conversation, memory, models].flatMap(owner => owner.studioRoutes.map(route => ({ ...route, owner }))),
      });
      const core = await ctx.plugin(conversation);
      const base = `http://127.0.0.1:${port}`;
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
      });
      expect(login.status).toBe(200);
      const { token } = await login.json() as { token: string };
      const call = (method: string, url: string, body?: unknown, origin = base) => fetch(base + url, {
        method, headers: { 'X-Kenshio-Token': token, Origin: origin, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const preferences = { modelUid: 'local/chat', fallbackUid: 'local/backup', voiceProfileId: 'voice1', knowledgeBaseIds: [2], memeTags: ['开心'], proactive: 'off' };
      const persona = { id: 'custom', name: '测试', body: '原始设定', memoryMode: 'persona', toolMode: 'none', preferences };
      const binding = { scopeKey: 'qq:group:123', personaId: persona.id };
      const memories = `${endpoint}/custom/memories`;
      const store = ctx.cognitive.personas;
      expect((await fetch(base + endpoint)).status).toBe(401);
      expect((await call('POST', endpoint, persona, 'https://foreign.invalid')).status).toBe(403);
      expect(store.get(persona.id)).toBeUndefined();
      expect((await call('POST', endpoint, persona)).status).toBe(200);
      expect(store.get(persona.id)?.preferences).toEqual(preferences);
      for (const invalid of [{ knowledgeBaseIds: ['1'] }, { modelUid: 'a', fallbackUid: 'a' }, { proactive: 'force' }, { memeTags: [''] }]) {
        expect((await call('PUT', endpoint, { ...persona, preferences: invalid })).status).toBe(400);
      }
      expect(store.get(persona.id)?.revision).toBe(1);
      expect((await call('GET', legacy)).status).toBe(404);
      expect((await call('POST', `${endpoint}/bind`, binding)).status).toBe(200);
      expect((await call('POST', `${endpoint}/custom/default`)).status).toBe(200);
      expect(await (await call('GET', endpoint)).json()).toMatchObject({
        defaultPersonaId: persona.id, bindings: [binding], longTermMode: 'off',
      });
      expect((await call('POST', memories, { content: '拒绝写入' })).status).toBe(403);
      expect((await call('GET', memories)).status).toBe(403);
      const full = await ctx.plugin(memory);
      const learning = await ctx.plugin(learn, { __dataDir: dataDir });
      const evolution = await ctx.plugin(evolve, { __dataDir: dataDir });
      for (const route of PERSONA_ROUTES) {
        const path = route.path.replace(endpoint, legacy).replace(':id', persona.id).replace(':atomId', 'unused');
        expect((await call(route.method, path, route.method === 'GET' ? undefined : persona)).status).toBe(404);
      }
      expect((await call('GET', '/api/ext/ext-persona-evolve/proposals')).status).toBe(200);
      expect((await call('POST', memories, { content: '喜欢咖啡' })).status).toBe(200);
      const atom = store.listSelfMemories(persona.id)[0]!;
      const proposal = store.proposeEvolution({ personaId: persona.id, proposedBody: '新提案' });
      const decision = Promise.withResolvers<'allowed-once'>();
      ctx.provide('approval', { request: () => decision.promise } as never);
      const tool = ctx.pipeline.listTools().find(item => item.name === 'persona_evolve_decide')!.spec;
      const pending = tool.execute({ id: proposal.id, decision: 'approve' }, { signal: new AbortController().signal });
      await learning.dispose();
      await evolution.dispose();
      decision.resolve('allowed-once');
      expect(await pending).toContain('已停用');
      expect(store.get(persona.id)?.body).toBe(persona.body);
      expect((await call('GET', legacy)).status).toBe(404);
      expect((await call('GET', endpoint)).status).toBe(200);
      await full.dispose();
      for (const mode of ['readonly', 'off'] as const) {
        const provider = await ctx.plugin(memory, { longTermEnabled: mode !== 'off', learningEnabled: false });
        expect((await call('POST', endpoint, { ...persona, id: 'plain' })).status).toBe(200);
        expect((await call('DELETE', `${endpoint}/plain`)).status).toBe(200);
        const before = store.get(persona.id)!;
        const edit = { id: persona.id, body: `手工编辑 ${mode}`, name: persona.name, expectedRevision: before.revision };
        expect((await call('PUT', endpoint, edit)).status).toBe(200);
        expect((await call('PUT', endpoint, edit)).status).toBe(409);
        expect(store.get(persona.id)).toMatchObject({ body: edit.body, toolMode: 'none', memoryMode: 'persona' });
        expect((await call('POST', `${endpoint}/unbind`, binding)).status).toBe(200);
        expect((await call('POST', `${endpoint}/bind`, binding)).status).toBe(200);
        expect((await call('POST', `${endpoint}/kenshio/default`)).status).toBe(200);
        expect((await call('DELETE', `${endpoint}/custom?force=1`)).status).toBe(403);
        expect(store.personaForSession(binding.scopeKey)?.id).toBe(persona.id);
        expect((await call('GET', memories)).status).toBe(mode === 'readonly' ? 200 : 403);
        expect((await call('POST', memories, { content: '不可写' })).status).toBe(403);
        expect((await call('DELETE', `${memories}/${atom.id}`)).status).toBe(403);
        expect(() => store.proposeEvolution({ personaId: persona.id, proposedBody: '禁止' })).toThrow();
        expect(() => store.decideEvolution(proposal.id, 'allowed-once')).toThrow();
        expect(() => store.deleteSelfMemory(persona.id, atom.id)).toThrow();
        expect(await (await call('GET', endpoint)).json()).toMatchObject({ longTermMode: mode, bindings: [binding] });
        await provider.dispose();
      }
      await ctx.plugin(memory);
      expect(store.listSelfMemories(persona.id)).toEqual([atom]);
      expect(store.listEvolutions(persona.id)).toEqual([proposal]);
      await core.dispose();
      expect((await call('GET', endpoint)).status).toBe(404);
    } finally {
      await ctx.root.fiber.dispose();
      expect(path.dirname(fs.realpathSync(rootDir))).toBe(os.tmpdir());
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
