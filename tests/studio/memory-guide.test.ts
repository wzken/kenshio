import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createKernel } from '../../src/kernel.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { memoryGuide } from '../../src/studio/memory-guide.ts';
import type { CognitiveApiOptions } from '../../src/studio/types.ts';
import type { MemoryGuideReport } from '../../src/shared/memory-guide.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const endpoint = '/api/cognitive/memory-guide';
const key = 'qq:private:1024';
function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const cognitive = createCognitiveLedger(db);
  const patchConfigFields = vi.fn(async () => ({ reloaded: false, requiresRestart: true }));
  const getConfigFields = vi.fn((): Record<string, unknown> => ({ learningEnabled: false }));
  const guide = { manager: { getConfigFields, patchConfigFields }, llm: {
    resolveModelInfo: vi.fn(() => { throw new Error('sensitive backend diagnostic'); }), embedProfile: vi.fn(() => undefined),
  } };
  const options: CognitiveApiOptions = { db, cognitive, guide };
  const get = (query?: Record<string, string>) => memoryGuide(options, { path: endpoint, method: 'GET', query });
  const post = (body: Record<string, unknown>) => memoryGuide(options, { path: endpoint, method: 'POST', body });
  return { db, cognitive, guide, options, get, post };
}

describe('Memory setup guide', () => {
  it('reports live vs saved mode and only projected consent for the selected private conversation', async () => {
    const { db, get, cognitive } = setup();
    cognitive.appendUtterance({ scopeKey: key, authorId: '1024', visibility: 'private', content: '不可回显的原话', meta: { origin: 'inbound' } });
    db.transaction(() => changeMemoryTopic(db, key, '职业', true, Date.now())).immediate();
    const before = db.serialize();
    const result = await get({ scopeKey: key });
    expect(result).toMatchObject({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: {
      active: 'full', saved: 'readonly', storage: true, chat: false, distill: false, vectors: 'unconfigured', restrictedTopics: 1,
    } });
    expect(JSON.stringify(result.body)).not.toMatch(/职业|工作|不可回显|sensitive/);
    expect((await get({ scopeKey: 'qq-work:private:1024' })).body).toMatchObject({ restrictedTopics: 0 });
    for (const query of [undefined, { scopeKey: 'qq:group:1024' }]) expect((await get(query)).body).toMatchObject({ restrictedTopics: null, care: null });
    expect((await get({ scopeKey: 'persona:private:1024' })).status).toBe(400);
    expect((await get({ scopeKey: key, uid: '1024' })).status).toBe(400);
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('only exercises a synthetic ephemeral database and never uses the live model or scope', async () => {
    const { db, post, guide } = setup();
    const before = db.serialize();
    expect(await post({ action: 'test' })).toMatchObject({ status: 200, body: { matched: true, isolated: true } });
    expect((await post({ action: 'test', scopeKey: key })).status).toBe(400);
    expect((await post({ action: 'test', text: '不可外发' })).status).toBe(400);
    expect(guide.llm.resolveModelInfo).not.toHaveBeenCalled();
    expect(guide.llm.embedProfile).not.toHaveBeenCalled();
    expect(guide.manager.patchConfigFields).not.toHaveBeenCalled();
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('rejects unexpected or stale settings and never grants proactive or webchat permissions', async () => {
    const { post, get, guide } = setup();
    const { version } = (await get()).body as MemoryGuideReport;
    const save = { action: 'save', choice: 'companion', confirm: 'global', version };
    for (const change of [{ confirm: true }, { choice: 'on' }, { scopeKey: key }, { enabled: true }, { config: {} }]) {
      expect((await post({ ...save, ...change })).status).toBe(400);
    }
    expect(guide.manager.patchConfigFields).not.toHaveBeenCalled();
    expect(await post(save)).toMatchObject({ status: 200, body: { saved: 'full', needsRestart: false } });
    expect(guide.manager.patchConfigFields).toHaveBeenCalledExactlyOnceWith('memory-system', {
      longTermEnabled: true, learningEnabled: true,
    }, { learningEnabled: false });
    guide.manager.getConfigFields.mockReturnValue({ longTermEnabled: false });
    expect((await post(save)).status).toBe(409);
    guide.manager.getConfigFields.mockReturnValue({ learningEnabled: 'damaged' });
    expect((await post(save)).status).toBe(503);
    expect(guide.manager.patchConfigFields).toHaveBeenCalledOnce();
  });

  it('uses authenticated same-origin control and preserves unrelated configuration in the actual host', async () => {
    const parent = fs.realpathSync(os.tmpdir());
    const rootDir = fs.mkdtempSync(path.join(parent, 'kenshio-guide-'));
    const password = randomUUID();
    const dataDir = path.join(rootDir, 'data');
    fs.mkdirSync(dataDir);
    const file = path.join(dataDir, 'plugin-configs.json');
    fs.writeFileSync(file, JSON.stringify({ 'memory-system': { config: { distillIntervalMs: 120000 } } }));
    vi.stubEnv('KENSHIO_WEBUI_HOST', '127.0.0.1');
    const listening = Promise.withResolvers<number>();
    try {
      const ctx = await createKernel({ rootDir, webuiPassword: password, safeMode: true, webuiPort: 0, registerSignalHandlers: false,
        onWebuiListening: listening.resolve });
      try {
        const origin = `http://127.0.0.1:${await listening.promise}`;
        const url = origin + endpoint;
        expect((await fetch(url)).status).toBe(401);
        const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
        const { token } = await login.json() as { token: string };
        const headers = { 'X-Kenshio-Token': token, 'Content-Type': 'application/json', origin };
        const read = async () => await (await fetch(url, { headers })).json() as MemoryGuideReport;
        const before = await read();
        expect(before).toMatchObject({ active: 'full', saved: 'full', storage: true, recall: true, schedule: { scanMs: 120000 } });
        const payload = JSON.stringify({ action: 'save', choice: 'privacy', confirm: 'global', version: before.version });
        const post = (o = origin) => fetch(url, { headers: { ...headers, origin: o }, method: 'POST', body: payload });
        expect((await post('https://other.invalid')).status).toBe(403);
        expect((await post()).status).toBe(200);
        expect((await post()).status).toBe(409);
        expect(await read()).toMatchObject({ active: 'full', saved: 'off' });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))['memory-system'].config)
          .toEqual({ distillIntervalMs: 120000, longTermEnabled: false, learningEnabled: false });
      } finally { await ctx.root.fiber.dispose(); }
    } finally {
      vi.unstubAllEnvs();
      expect(path.dirname(rootDir)).toBe(parent);
      expect(fs.realpathSync(rootDir)).toBe(rootDir);
      fs.rmSync(rootDir, { recursive: true });
    }
  });
});
