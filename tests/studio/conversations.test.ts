import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { conversationColumns } from '../../src/ledger/conversation-index.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { readConversations } from '../../src/studio/conversations.ts';
import * as pluginManager from '../../src/plugins/webui/plugin-manager.ts';
import * as webui from '../../src/plugins/webui/index.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { installConversationLedger } from '../../src/plugins/memory-ledger.ts';
import { createLiveHarness, groupEvent, webchatEvent } from '../engine/live-harness.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture(filename = ':memory:') {
  const db = new Database(filename);
  cleanups.push(() => db.close());
  initLedgerSchema(db);
  const wall = createPrivacyWall(db);
  let n = 0;
  function add(content: string, options: { scope?: string; visibility?: string; persona?: string;
    adapter?: string | null; meta?: Record<string, unknown>; reply?: boolean; message?: string } = {}) {
    const { scope = 'qq:group:g:1', visibility = 'group_shared', adapter = 'onebot', persona, meta, reply, message } = options;
    const id = `test-${++n}`;
    db.prepare(`INSERT INTO atoms (id,kind,scope_key,visibility,adapter_id,persona_id,content,author_id,
      sender_role,message_id,meta,created_at,enriched_text) VALUES (?,'utterance',?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, scope, visibility, adapter, persona ?? null, content, reply ? null : 'u', reply ? null : 'admin',
        message ?? null, JSON.stringify({ ...(reply ? { source: 'reply.send' } : { origin: 'inbound' }), ...meta }), n, 'hidden');
    return n;
  }
  const get = (query = '') => readConversations(db, wall, new URLSearchParams(query));
  return { db, add, get, wall };
}

it('uses the current expression index for the same eligible rows as the reader', () => {
  const { db, add } = fixture();
  add('inbound');
  add('internal', { meta: { source: 'maintenance' } });
  const { eligible } = conversationColumns('a.');
  const query = `SELECT a.content FROM atoms a INDEXED BY idx_atoms_conversations WHERE ${eligible}`;
  expect(db.prepare(query).all()).toEqual([{ content: 'inbound' }]);
});

it('refreshes only committed summaries across connections, including inherited provenance and search', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-conversation-index-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'ledger.db');
  const { db, get, add } = fixture(filename);
  const writer = new Database(filename);
  cleanups.push(() => writer.close());
  add('needle', { meta: { instanceId: 'A' } });
  add('reply', { reply: true, adapter: null, meta: { impulseId: 'test-1' } });
  expect(get('q=needle').body).toMatchObject({ items: [{ count: 2, instance: 'A' }] });
  db.pragma('query_only = ON');
  writer.prepare('UPDATE atoms SET meta = ? WHERE seq = 1').run('{"origin":"inbound","instanceId":"B"}');
  expect(get('q=needle').body).toMatchObject({ items: [{ count: 2, instance: 'B' }] });
  writer.exec('UPDATE atoms SET is_active = 0 WHERE seq = 1');
  expect(get('q=needle').body).toMatchObject({ total: 0, bots: ['[null,null]'] });
  expect(get().body).toMatchObject({ items: [{ id: 2, count: 1, source: 'unknown' }] });
  expect(get('id=1').status).toBe(404);
  writer.exec('UPDATE atoms SET is_active = 1 WHERE seq = 1');
  expect(get('q=needle').body).toMatchObject({ items: [{ count: 2, instance: 'B' }] });
  writer.prepare('UPDATE atoms SET meta = ? WHERE seq = 1').run('{');
  expect(get('q=needle').body).toMatchObject({ total: 0 });
});

it('rechecks both privacy clauses on a hot cache and never publishes a rolled-back revision', () => {
  const { db, get, add, wall } = fixture();
  add('needle');
  add('reply', { reply: true, adapter: null, meta: { impulseId: 'test-1' } });
  expect(get('q=needle').body).toMatchObject({ items: [{ count: 2 }] });
  const clause = wall.clause;
  wall.clause = (viewer, alias, options) => alias === 'p' ? { sql: '0', params: [] } : clause(viewer, alias, options);
  expect(get('q=needle').body).toMatchObject({ items: [{ count: 1 }] });
  wall.clause = () => ({ sql: '0', params: [] });
  expect(get().body).toMatchObject({ items: [], total: 0, bots: [] });
  expect(get('id=1').status).toBe(404);
  wall.clause = clause;
  expect(get().body).toMatchObject({ items: [{ count: 2 }] });
  expect(() => db.transaction(() => {
    add('rolled back');
    expect(get('q=rolled').body).toMatchObject({ items: [{ count: 3 }] });
    throw new Error('rollback');
  })()).toThrow('rollback');
  add('committed');
  expect(get('q=rolled').body).toMatchObject({ total: 0 });
  expect(get('q=committed').body).toMatchObject({ items: [{ count: 3 }] });
});

it('refuses an incomplete conversation index without seeding historical partitions', () => {
  const { db, add } = fixture();
  db.exec(`DROP TRIGGER trg_conversation_insert; DROP TRIGGER trg_conversation_update;
    DROP TABLE conversation_revisions; DROP INDEX idx_atoms_conversations`);
  add('old');
  const before = db.serialize();
  expect(() => initLedgerSchema(db)).toThrow(/idx_atoms_conversations/);
  expect(db.serialize().equals(before)).toBe(true);
});

it('validates current indexes without changing originals or coercing malicious metadata', () => {
  const { db, get, add } = fixture();
  add('old', { message: '{"id":1}', meta: { origin: undefined, sessionOnly: true } });
  add('bad reference', { meta: { replyToMessageId: { id: 1 } } });
  add('not an instance', { meta: { instanceId: ['private'] } });
  add('not an instance', { meta: { instanceId: 'bad\u0000key' } });
  add('malformed');
  db.prepare('UPDATE atoms SET meta = ? WHERE seq = 5').run('{');
  const original = db.prepare('SELECT * FROM atoms ORDER BY seq').all();
  initLedgerSchema(db);
  initLedgerSchema(db);
  expect(db.prepare('SELECT * FROM atoms ORDER BY seq').all()).toEqual(original);
  expect(get().body).toMatchObject({ total: 1, items: [{ count: 2 }] });
  expect(get('q=old').body).toMatchObject({ total: 1, items: [{ id: 1, count: 2 }] });
  expect(get('q=instance').body).toMatchObject({ total: 0 });
  expect(get('id=3').status).toBe(404);
  expect(JSON.stringify(get('id=1').body)).not.toContain('quote');
  add('after validation');
  expect(get().body).toMatchObject({ items: [{ count: 3 }] });
});

it('keeps network-specific bot IDs, full counts, literal search and all bot options when paging', () => {
  const { get, add } = fixture();
  const work = { scope: 'qq-work:group:g:1', adapter: 'onebot-work' };
  add('Needle_100%', work);
  add('other', work);
  add('unrelated');
  add('private', { scope: 'qq:private:1', visibility: 'private' });
  const botKey = '["onebot-work",null]';
  const query = new URLSearchParams({ q: 'needle_100%', bot: botKey, type: 'group', source: 'platform', sort: 'count' });
  expect(get(query.toString()).body).toMatchObject({ total: 1, bots: ['["onebot",null]', botKey],
    items: [{ network: 'qq-work', adapter: 'onebot-work', botKey, count: 2, id: 1 }] });
  expect(get('q=needle_100%25&page=2').body).toMatchObject({ total: 1, items: [] });
  expect(get('q=qq-work').body).toMatchObject({ total: 1, items: [{ count: 2 }] });
  expect(get('q=needleX100').body).toMatchObject({ total: 0 });
});

it('isolates scopes, instance, persona and reply provenance; resolves only authorized quotes', () => {
  const { add, get } = fixture();
  const id = add('原话', { message: 'm', meta: { instanceId: 'A', observed: true, privateNotes: 'hidden' } });
  add('回复', { adapter: null, reply: true, meta: { impulseId: 'test-1', replyToMessageId: 'm' } });
  add('跨区引用', { meta: { instanceId: 'A', replyToMessageId: 'private' } });
  add('hidden-private', { visibility: 'private', message: 'private', meta: { instanceId: 'A' } });
  add('hidden-other', { scope: 'qq:group:g:2', meta: { instanceId: 'A' } });
  add('hidden-persona', { persona: 'p', meta: { instanceId: 'A' } });
  add('hidden-bot', { meta: { instanceId: 'B' } });
  add('hidden-adapter', { adapter: 'other', meta: { instanceId: 'A' } });
  add('hidden-tool', { meta: { source: 'memory.upsert' } });
  add('hidden-synthetic', { meta: { origin: 'synthetic' } });
  add('hidden-bad', { scope: 'invalid' });
  const internal = add('hidden-internal', { scope: 'persona:group:internal' });
  expect(get(`id=${internal}`).status).toBe(404);
  const history = get(`id=${id}`);
  expect(history.body).toMatchObject({ messages: [
    { content: '原话', observed: true, role: 'admin' }, { content: '回复', assistant: true, quote: '原话' },
    { content: '跨区引用', quote: null },
  ] });
  expect(JSON.stringify(history)).not.toContain('hidden');
  expect(get('q=hidden-private').body).toMatchObject({ total: 0 });
  expect(get('id=4').status).toBe(404);
  expect(get('id=6').body).toMatchObject({ messages: [{ content: 'hidden-persona' }] });
  expect(get('id=1&scopeKey=private').status).toBe(400);
  expect(get('id=1&id=4').status).toBe(400);
});

it('never substitutes unverified quote metadata, duplicate IDs or malformed rows for original text', () => {
  const { db, add, get } = fixture();
  const id = add('第一条', { message: 'duplicate' });
  add('第二条', { reply: true, meta: { platformMessageId: 'duplicate' } });
  add('消息不可定位', { meta: { replyToMessageId: 'duplicate', quoted: { text: 'hidden' } } });
  add('机器人回复', { reply: true, meta: { platformMessageId: 'bot-1' } });
  add('引用机器人', { meta: { replyToMessageId: 'bot-1' } });
  const bad = add('hidden');
  db.prepare('UPDATE atoms SET meta = ? WHERE seq = ?').run('{', bad);
  const history = get(`id=${id}`).body;
  expect(history).toMatchObject({ messages: [{}, {}, { quote: null }, {}, { quote: '机器人回复' }] });
  const later = add('后续同号', { message: 'bot-1' });
  expect(get(`id=${id}&before=${later}`).body).toMatchObject({ messages: [{}, {}, { quote: null }, {}, { quote: null }] });
  expect(JSON.stringify(history)).not.toContain('hidden');
  expect(get(`id=${bad}`).status).toBe(404);
  expect(get('q=hidden').body).toMatchObject({ total: 0 });
});

it('keeps web and missing sources distinct and paginates without writes or duplicated earlier messages', () => {
  const { db, get, add } = fixture();
  const web = add('网页', { scope: 'web:private:1', visibility: 'private', adapter: 'webchat' });
  add('来源不明', { adapter: null, reply: true });
  for (let i = 0; i < 51; i++) add(String(i));
  for (let i = 0; i < 30; i++) add('group', { scope: `qq:group:${i}` });
  db.pragma('query_only = ON');
  expect(get('type=private&source=web').body).toMatchObject({ total: 1, items: [{ id: web }] });
  expect(get('source=unknown').body).toMatchObject({ total: 1 });
  expect(get('page=2').body).toMatchObject({ total: 33, items: [{ id: 3 }, { id: 2 }, { id: 1 }] });
  expect(get('id=3').body).toMatchObject({ hasEarlier: true, messages: expect.arrayContaining([{ seq: 4, created: 4,
    content: '1', author: null, authorId: 'u', role: 'admin', assistant: false, observed: false }]) });
  expect(get('id=3&before=4').body).toMatchObject({ hasEarlier: false, messages: [{ seq: 3 }] });
});

it('reads observed messages, quoted roles and delivered replies from live uniqueSession turns', async () => {
  const h = await createLiveHarness({ runnerConfig: { uniqueSession: true } });
  try {
    await h.send(groupEvent({ messageId: 'm1', senderRole: 'owner', isAtBot: false, text: '今天下雨了' }));
    await h.send(groupEvent({ messageId: 'm2', senderRole: 'admin', replyToId: 'm1', text: '明天呢？' }));
    await h.send(groupEvent({ senderId: 'u2', text: '另一个会话', isAtBot: false }));
    await h.send(webchatEvent({ humanInput: true, text: '试聊' }));
    const read = (query: string) => readConversations(h.db, h.ctx.cognitive.privacy, new URLSearchParams(query)).body;
    const page = read('q=下雨') as { items: { id: number }[] };
    expect(page).toMatchObject({ total: 1, items: [{ scopeKey: 'qq:group:100:u1', adapter: 'onebot', count: 3 }] });
    expect(read(`id=${page.items[0]!.id}`)).toMatchObject({ messages: [
      { author: 'Alice', content: '今天下雨了', observed: true, role: 'owner' },
      { content: '明天呢？', observed: false, role: 'admin', quote: '今天下雨了' },
      { assistant: true, content: '收到啦' },
    ] });
    expect(read('source=web')).toMatchObject({ total: 1, items: [{ scopeKey: 'web:private:web-guest', count: 2 }] });
  } finally { await h.close(); }
});

it('requires WebUI authentication and exposes only GET with a live ledger', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-conversations-'));
  const dataDir = path.join(rootDir, 'data');
  const ctx = new Context();
  try {
    fs.mkdirSync(dataDir);
    let port = 0;
    const password = 'test-conversations';
    await ctx.plugin(pluginManager, { rootDir, dataDir });
    await ctx.plugin(webui, { rootDir, dataDir, host: '127.0.0.1', port: 0, password,
      onListening: p => { port = p; } });
    const base = `http://127.0.0.1:${port}/api`;
    const endpoint = `${base}/conversations`;
    expect((await fetch(endpoint)).status).toBe(401);
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const headers = { 'X-Kenshio-Token': (await login.json()).token, 'Content-Type': 'application/json' };
    expect((await fetch(endpoint, { headers })).status).toBe(503);
    await ctx.plugin(storage, { dataDir });
    const ledger = installConversationLedger(ctx);
    const response = await fetch(endpoint, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({ items: [], total: 0 });
    const atom = ledger.appendUtterance({ scopeKey: 'qq:private:15', visibility: 'private', adapterId: 'onebot',
      authorId: '15', content: '只读测试', meta: { origin: 'inbound', sessionOnly: true, token: 'hidden' } });
    expect(await (await fetch(endpoint, { headers })).json()).toMatchObject({ items: [{ id: atom.seq, count: 1 }] });
    const detail = await (await fetch(`${endpoint}?id=${atom.seq}`, { headers })).json();
    expect(detail).toMatchObject({ messages: [{ content: '只读测试' }] });
    expect(JSON.stringify(detail)).not.toContain('hidden');
    expect((await fetch(endpoint, { headers, method: 'POST', body: '{}' })).status).toBe(405);
  } finally {
    await ctx.root.fiber.dispose();
    fs.rmSync(rootDir, { force: true, recursive: true });
  }
});
