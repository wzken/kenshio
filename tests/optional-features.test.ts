import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeProactiveConfig, type Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import { defaultMemoryProfile } from '../src/memory-profile.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import * as learn from '../plugins/ext-persona-learn/index.ts';
import * as evolve from '../plugins/ext-persona-evolve/index.ts';
import { createLongTermContext } from '../src/ledger/long-term-context.ts';
import { connectionFollowups, readConnectionBook } from '../src/ledger/connection.ts';
import { searchAtomsFts } from '../src/ledger/indexes.ts';
import { LONG_TERM_SOURCE_SQL } from '../src/ledger/learning-policy.ts';
import { createProactiveConfigStore } from '../src/ledger/proactive-config.ts';
import { createCognitiveApi } from '../src/studio/cognitive-api.ts';
import { createFakeLlm, groupEvent, privateEvent } from './engine/live-harness.ts';

const scopeKey = 'optional:group:100';
const scope = { scopeKey, visibility: 'group_shared' } as const;
const viewer = { scopeKey, network: 'optional', chatType: 'group' } as const;
const png = Buffer.from('89504e470d0a1a0a010203', 'hex');
let root: string | undefined;
let running: Context | undefined;

async function boot(memory: Record<string, unknown> = {}, media: Record<string, unknown> = {}) {
  await running?.root.fiber.dispose();
  running = undefined;
  root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-optional-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'plugin-configs.json'), JSON.stringify({
    'memory-system': { config: memory }, 'media-runtime': { config: media }, pipeline: { config: { debounceMs: 0 } },
  }));
  const ctx = await createKernel({ rootDir: root, safeMode: true, registerSignalHandlers: false, webuiListen: false });
  running = ctx;
  const llm = createFakeLlm({ visionReply: JSON.stringify({ caption: '橘猫开心', isMeme: true, memeConfidence: 0.95, moodTags: ['开心'] }) });
  vi.spyOn(ctx.llm, 'chat').mockImplementation(llm.service.chat);
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(llm.service.resolveModelInfo);
  vi.spyOn(ctx.llm, 'transcribe').mockImplementation(llm.service.transcribe);
  vi.spyOn(ctx.llm, 'embedProfile').mockReturnValue(undefined);
  vi.spyOn(ctx.llm, 'embed').mockImplementation(llm.service.embed);
  const send = vi.fn(async () => {});
  ctx.platform.registerAdapter({
    id: 'optional', network: 'optional', send,
    capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: true, actions: [] },
  });
  const chat = (text: string) => ctx.ingress.submit(groupEvent({ platform: 'optional', text, scopeKey }));
  const tools = ctx.pipeline.listTools().map(({ name }) => name);
  return { ctx, llm, chat, tools, dataDir, send };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.root.fiber.dispose();
  running = undefined;
  if (root) {
    expect(fs.realpathSync(root)).toBe(root);
    expect(path.dirname(root)).toBe(os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

describe('长期记忆与基础会话', () => {
  it.each([{ learningEnabled: false }, { longTermEnabled: false }])('停学期间的撤回在冷重启后仍阻止私聊引用和预约：%j', async mode => {
    const key = 'optional:private:u1';
    const { ctx, llm } = await boot();
    const original = ctx.cognitive.appendUtterance({ scopeKey: key, visibility: 'private', authorId: 'u1',
      content: '我明天去面试。', meta: { origin: 'inbound' } });
    const api = createCognitiveApi({ db: ctx.storage.db, cognitive: ctx.cognitive });
    const path = '/api/cognitive/connection';
    const dueAt = Date.now() + 3600_000;
    let page = await api.handle({ path, method: 'GET', query: { scopeKey: key } });
    for (const action of ['bookmark', 'allow', 'schedule']) {
      const { version } = page.body as { version: string };
      page = await api.handle({ path, method: 'POST', body: { scopeKey: key, sourceId: original.id, version, confirm: true,
        action, ...(action === 'schedule' ? { dueAt } : {}) } });
      expect(page.status).toBe(200);
    }
    const send = (bot: Context, text: string) => bot.ingress.submit(privateEvent({ platform: 'optional', scopeKey: key, text }));
    const label = '当前私聊授权的临时参考';
    const appointment = readConnectionBook(ctx.storage.db, key).items[0]!.care!;
    ctx.storage.db.prepare(`INSERT INTO companion_consents (scope_key, source_id, attendee, appointment_id, due_at, confirmed_at)
      VALUES (?,?,?,?,?,?)`).run(key, original.id, 'u1', appointment.id, dueAt, Date.now());
    expect(connectionFollowups(ctx.storage.db, key, dueAt)).toHaveLength(1);
    await send(ctx, '明天如何安排行程？');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain(label);
    const paused = await boot(mode);
    // Conversation, not the dedicated pause command: retained only as negative evidence.
    const withdrawal = '关于这事，别再提醒我了。';
    await send(paused.ctx, withdrawal);
    expect(paused.ctx.cognitive.recentAtoms(key).find(a => a.content === withdrawal)?.meta.sessionOnly).toBe(true);
    expect(paused.llm.calls).toHaveLength(1);
    expect(JSON.stringify(paused.llm.calls[0]!.messages)).not.toContain(label);
    const resumed = await boot();
    expect(connectionFollowups(resumed.ctx.storage.db, key, dueAt)).toEqual([]);
    await send(resumed.ctx, '今天如何安排行程？');
    expect(resumed.llm.calls).toHaveLength(1);
    expect(JSON.stringify(resumed.llm.calls[0]!.messages)).not.toContain(label);
    expect(searchAtomsFts(resumed.ctx.storage.db, '提醒')).toEqual([]);
  });

  it.each([{ learningEnabled: false }, { longTermEnabled: false }])('本人直接要求勿扰不需要开放学习或调用模型：%j', async mode => {
    const { ctx, llm, send } = await boot(mode);
    const key = 'optional:private:u1';
    await ctx.ingress.submit(privateEvent({ platform: 'optional', scopeKey: key, text: '别再提醒我了。' }));
    expect(llm.calls).toHaveLength(0);
    expect(send).toHaveBeenCalledOnce();
    expect(ctx.cognitive.recentAtoms(key)).toHaveLength(0);
    const resumed = await boot();
    expect(resumed.ctx.storage.db.prepare('SELECT attendee FROM companion_pauses WHERE scope_key=?').pluck().get(key)).toBe('u1');
    expect(resumed.ctx.cognitive.recentAtoms(key)).toHaveLength(0);
  });

  it('长期上下文只读取可见画像，跳过自动召回时不注入角色经历', async () => {
    const { ctx } = await boot();
    const { personas, privacy, coreBlocks } = ctx.cognitive;
    const personaId = personas.getDefault()!.id;
    const build = createLongTermContext(ctx.storage.db, privacy, personas);
    const input = { personaId, scopeKey, viewer, tools: [], current: { text: '你好' } } as const;
    coreBlocks.upsert({ ...scope, key: 'a', label: '公开', content: '本群画像' });
    coreBlocks.upsert({ ...scope, scopeKey: 'optional:group:200', key: 'b', label: '其他', content: '其他群画像' });
    personas.addSelfMemory(personaId, { content: '最近的经历' });
    expect(build(input, 4).experiences).toMatchObject([{ content: '最近的经历' }]);
    expect(build({ ...input, skipAutomaticRecall: true }, 4)).toMatchObject({ blocks: [{ content: '本群画像' }], experiences: [], selfBlocks: [] });
    expect(build({ ...input, scopeKey: 'optional:group:200' }, 4).blocks).toEqual([]);
  });

  it('卸载或换成只读提供者时撤销采样和演化，恢复读写时只注册一次', async () => {
    const { ctx, dataDir } = await boot();
    await ctx.plugin(learn, { __dataDir: dataDir });
    await ctx.plugin(evolve, { __dataDir: dataDir });
    const active = () => ctx.pipeline.listTools().filter(t => ['persona_learn', 'persona_evolve_propose'].includes(t.name));
    const observe = (messageId: string) => {
      const event = groupEvent({ groupId: '100', messageId, text: `今天大家想去看什么电影呀${messageId}` });
      ctx.cognitive.appendUtterance({ id: messageId, scopeKey: 'qq:group:100', visibility: 'group_shared', adapterId: event.platform,
        messageId, authorId: event.senderId, content: event.text, meta: { impulseId: messageId, observed: true, origin: 'inbound' } });
      ctx.emit('turn/observed', { scopeKey: 'qq:group:100', event });
    };
    expect(active()).toHaveLength(2);
    observe('before');
    const [owner] = ctx.registry.get(memorySystem)!.fibers;
    await owner!.dispose();
    expect(active()).toHaveLength(0);
    observe('absent');
    const readOnly = await ctx.plugin(memorySystem, { learningEnabled: false });
    expect(active()).toHaveLength(0);
    observe('readonly');
    await readOnly.dispose();
    const restored = await ctx.plugin(memorySystem);
    expect(active()).toHaveLength(2);
    observe('restored');
    await restored.dispose();
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'plugin-data/ext-persona-learn/samples.json'), 'utf8')).samples)
      .toMatchObject([{ atomId: 'before' }, { atomId: 'restored' }]);
  });

  it('召回中卸载取消嵌入，在途回合仍正常投递且不携带失效工具或旧核心块', async () => {
    const { ctx, chat, llm, send } = await boot();
    ctx.cognitive.coreBlocks.upsert({ ...scope, key: 'prefs', label: '偏好', content: '撤销时不可注入' });
    vi.mocked(ctx.llm.embedProfile).mockImplementation(llm.service.embedProfile);
    const entered = Promise.withResolvers<AbortSignal>();
    vi.mocked(ctx.llm.embed).mockImplementationOnce(({ signal }) => {
      entered.resolve(signal!);
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    });
    const turn = chat('回忆一下我们的旅行计划');
    const signal = await entered.promise;
    const [owner] = ctx.registry.get(memorySystem)!.fibers;
    await owner!.dispose();
    await turn;
    expect(signal.aborted).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(JSON.stringify(llm.calls.at(-1))).not.toMatch(/memory_recall|memory_save|撤销时不可注入/);
    expect(ctx.cognitive.recentAtoms(scopeKey)[0]).toMatchObject({ meta: { source: 'reply.send', sessionOnly: true } });
  });

  it('真实卸载撤销写入、检索、提示及工具，重新装配不追学，原会话、角色与媒体不重建', async () => {
    const { ctx, chat, llm } = await boot();
    const { cognitive, workingMemory, ingress, media, effects, sessionAccess } = ctx;
    const persona = cognitive.personas.getDefault()!;
    const saved = cognitive.appendClaim({ ...scope, content: '白熊岛观鲸喜好', subjectKey: 'travel' });
    cognitive.personas.addSelfMemory(persona.id, { content: '卸载前角色经历' });
    cognitive.coreBlocks.upsert({ ...scope, key: 'prefs', label: '偏好', content: '不可注入的旧核心块' });
    const writer = ctx.longTermMemory.writer!;
    const recall = ctx.recall;
    const [owner] = ctx.registry.get(memorySystem)!.fibers;
    await owner!.dispose();
    for (const key of ['longTermMemory', 'recall', 'distiller', 'embeddingBackfill'] as const) expect(ctx.get(key)).toBeUndefined();
    expect(ctx.cognitive).toBe(cognitive);
    expect(ctx.workingMemory).toBe(workingMemory);
    expect(ctx.ingress).toBe(ingress);
    expect(ctx.media).toBe(media);
    expect(ctx.effects).toBe(effects);
    expect(sessionAccess.longTermMode).toBe('off');
    expect(ctx.pipeline.listTools().map(tool => tool.name)).toEqual(expect.arrayContaining(['kernel_persona', 'read_inbound_file']));
    expect(ctx.pipeline.listTools().some(tool => tool.plugin === 'memory-system')).toBe(false);
    const claim = { ...scope, content: '禁止写入', subjectKey: 'disabled' };
    expect(() => writer.appendClaim(claim)).toThrow(/写入已关闭/);
    expect(() => cognitive.appendClaim(claim)).toThrow(/写入已关闭/);
    expect(() => cognitive.personas.addSelfMemory(persona.id, { content: '禁止写入' })).toThrow(/写入已关闭/);
    expect(() => recall.recall({ scopeKey, viewer, text: '白熊岛' })).toThrow(/unloaded/);
    expect(await effects.dispatch([{ type: 'memory.upsert', ...claim }])).toMatchObject([{ ok: false, error: 'memory_learning_disabled' }]);
    await ctx.ingress.submit(groupEvent({ platform: 'optional', scopeKey, text: '停学现场白熊岛', senderRole: 'member',
      quoted: { messageId: 'original-id', text: '引用不写入元数据' } }));
    const first = llm.calls.at(-1)!;
    await chat('继续刚才的话题');
    const second = llm.calls.at(-1)!;
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.tools).toEqual(first.tools);
    expect(second.systemPrompt).toContain(persona.body.trim());
    expect(JSON.stringify(second.messages)).toContain('停学现场白熊岛');
    expect(JSON.stringify(second)).not.toMatch(/白熊岛观鲸喜好|卸载前角色经历|不可注入的旧核心块/);
    const history = cognitive.recentAtoms(scopeKey, { kinds: ['utterance'] });
    expect(history.map(row => row.meta.sessionOnly)).toEqual([true, true, true, true]);
    expect(history.at(-1)).toMatchObject({ senderRole: 'member', adapterId: 'optional', meta: { replyToMessageId: 'original-id' } });
    expect(JSON.stringify(history.at(-1)?.meta)).not.toContain('引用不写入元数据');
    expect(history[0]?.adapterId).toBe('optional');
    expect((await enrichImage(ctx)).caption).toBe('橘猫开心');
    await ctx.plugin(memorySystem);
    expect(sessionAccess.longTermMode).toBe('full');
    expect(() => writer.appendClaim(claim)).toThrow(/写入已关闭/);
    expect(ctx.cognitive.getAtom(saved.id)?.content).toBe(saved.content);
    expect(searchAtomsFts(ctx.storage.db, '停学现场')).toEqual([]);
    expect(await ctx.distiller.distill(scopeKey)).toMatchObject({ skipped: 'empty', processed: 0 });
    await chat('聊聊白熊岛观鲸喜好');
    expect(llm.calls.at(-1)?.systemPrompt).toContain('不可注入的旧核心块');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('卸载前角色经历');
  });

  it('区分旧记录与非学习期原话，损坏的用途标记不作为长期来源', async () => {
    const { ctx } = await boot();
    const check = ctx.storage.db.prepare<[string], number>(`SELECT ${LONG_TERM_SOURCE_SQL} FROM (SELECT ? AS meta) a`).pluck();
    expect(check.get('{}')).toBe(1);
    expect(check.get('{"origin":"inbound"}')).toBe(1);
    for (const invalid of ['{"sessionOnly":true}', '{"sessionOnly":"false"}', '{"sessionOnly":null}', '[]', '{']) {
      expect(check.get(invalid)).toBe(0);
    }
  });

  it('非法开关值不得被忽略后回退为默认开启', async () => {
    await expect(boot({ longTermEnabled: 'false' })).rejects.toThrow(/longTermEnabled/);
    await expect(boot({}, { memeCollectionEnabled: 0 })).rejects.toThrow(/memeCollectionEnabled/);
  });

  it('只断言已选择的能力，选中但不提供服务仍拒绝启动', async () => {
    const profile = defaultMemoryProfile(undefined, () => ({ longTermEnabled: false }));
    expect(profile[0]?.services).toEqual(['cognitive', 'recentHistory', 'workingMemory', 'sessionAccess']);
    expect(profile[1]?.services).toEqual([]);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-optional-'));
    await expect(createKernel({ rootDir: root, safeMode: true, registerSignalHandlers: false, webuiListen: false,
      memoryProfile: [{ ...profile[0]!, services: [...profile[0]!.services, 'recall'] }],
    })).rejects.toThrow(/recall/);
  });

  it('停用时保留人格、近期和授权，但不注入旧事实、核心块或角色经历；重启后不追学', async () => {
    const first = await boot();
    const ledger = first.ctx.cognitive;
    const persona = ledger.personas.getDefault()!;
    ledger.personas.addSelfMemory(persona.id, { content: '旧角色经历' });
    ledger.coreBlocks.upsert({ ...scope, key: 'prefs', label: '偏好', content: '旧核心偏好' });
    const old = ledger.appendClaim({ ...scope, content: '咖啡旧事实', subjectKey: 'coffee' });
    const { ctx, chat, llm, tools } = await boot({ longTermEnabled: false });
    expect(tools).toEqual(expect.arrayContaining(['kernel_persona', 'read_inbound_file', 'send_meme']));
    expect(tools.filter((name) => name.startsWith('memory_') || name === 'kernel_memory')).toEqual([]);
    for (const name of ['recall', 'distiller', 'embeddingBackfill'] as const) expect(ctx.get(name)).toBeUndefined();
    llm.controller.reply = '火星月光回复';
    await chat('极光雪原咖啡');
    await chat('接着说刚才的话题');
    const request = llm.calls.at(-1)!;
    expect(request.systemPrompt).toContain(persona.body.trim());
    expect(JSON.stringify(request.messages)).toContain('极光雪原咖啡');
    expect(JSON.stringify(request.messages)).toContain('助手: 火星月光回复');
    expect(JSON.stringify(request)).not.toMatch(/旧角色经历|旧核心偏好|咖啡旧事实/);
    expect(ctx.llm.embed).not.toHaveBeenCalled();
    expect(ctx.cognitive.listGroupMembers(scopeKey).some((item) => item.uid === 'u1')).toBe(true);
    expect(ctx.cognitive.withdrawGroupMembership('u1', scopeKey)).toBe(1);
    expect(ctx.cognitive.recentAtoms(scopeKey, { kinds: ['utterance'] }).map((row) => row.meta.sessionOnly))
      .toEqual([true, true, true, true]);
    expect(searchAtomsFts(ctx.storage.db, '极光雪原')).toEqual([]);
    expect(searchAtomsFts(ctx.storage.db, '火星月光')).toEqual([]);
    expect(() => ctx.cognitive.appendClaim({ ...scope, subjectKey: 'x', content: '禁止写入' })).toThrow(/写入已关闭/);
    expect(() => ctx.cognitive.personas.addSelfMemory(persona.id, { content: '禁止写入' })).toThrow(/写入已关闭/);
    await expect(ctx.effects.dispatch([{ type: 'memory.upsert', ...scope, content: '禁止写入', subjectKey: 'x' }]))
      .resolves.toMatchObject([{ ok: false, error: 'memory_learning_disabled' }]);
    const studio = createCognitiveApi({ db: ctx.storage.db, cognitive: ctx.cognitive });
    for (const route of ['recall-lab', 'distill']) {
      expect((await studio.handle({ method: 'POST', path: `/api/cognitive/${route}` })).status).toBe(404);
    }
    expect((await studio.handle({ method: 'POST', path: '/api/cognitive/claims' })).status).toBe(403);
    const resumed = await boot();
    expect(resumed.ctx.cognitive.getAtom(old.id)?.content).toBe('咖啡旧事实');
    for (const text of ['极光雪原', 'Alice', '今天']) {
      const hits = resumed.ctx.recall.recall({ scopeKey, viewer, text }).hits;
      expect(hits.every((hit) => !resumed.ctx.cognitive.getAtom(hit.atomId)?.meta.sessionOnly)).toBe(true);
    }
    expect(await resumed.ctx.distiller.distill(scopeKey)).toMatchObject({ skipped: 'empty', processed: 0 });
    expect(resumed.llm.calls).toHaveLength(0);
  });

  it('停用期间已投递的回复跨重启补账时仍不可被学习或重发', async () => {
    const off = await boot({ longTermEnabled: false });
    off.ctx.storage.db.exec(`CREATE TEMP TRIGGER block_optional_reply BEFORE INSERT ON atoms
      WHEN NEW.kind = 'utterance' BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
    const reply = { type: 'reply.send', scopeKey, content: { text: '不可追学回复' }, idempotencyKey: 'test-recovery' } as const;
    expect(await off.ctx.effects.dispatch([reply])).toMatchObject([{ ok: false, error: 'ledger unavailable' }]);
    expect(off.send).toHaveBeenCalledOnce();
    const resumed = await boot();
    expect(await resumed.ctx.effects.dispatch([reply])).toMatchObject([{ ok: true }]);
    expect(resumed.send).not.toHaveBeenCalled();
    expect(resumed.ctx.cognitive.recentAtoms(scopeKey)).toMatchObject([{ meta: { sessionOnly: true } }]);
    expect(await resumed.ctx.distiller.distill(scopeKey)).toMatchObject({ skipped: 'empty' });
  });

  it('只读模式只装配检索，禁止学习、向量回填和热度写入', async () => {
    const first = await boot();
    const old = first.ctx.cognitive.appendClaim({ ...scope, content: '冰岛冰川远足', subjectKey: 'trip' });
    const { ctx, tools, chat, llm } = await boot({ learningEnabled: false });
    expect(ctx.get('distiller')).toBeUndefined();
    expect(ctx.get('embeddingBackfill')).toBeUndefined();
    expect(ctx.recall.recordAutoAccess).toBeUndefined();
    expect(tools.filter((name) => name.startsWith('memory_')).sort()).toEqual(['memory_evidence', 'memory_recall']);
    await chat('聊聊冰岛冰川');
    expect(JSON.stringify(llm.calls.at(-1)?.messages)).toContain('冰岛冰川远足');
    const event = groupEvent({ scopeKey });
    expect(await ctx.pipeline.invokeTool('kernel_memory', { input: '记 新事实' }, event)).toContain('只读');
    await expect(ctx.pipeline.invokeTool('memory_save', { content: '新事实' }, event)).rejects.toThrow();
    expect(await ctx.pipeline.invokeTool('memory_recall', { query: '冰岛' }, event)).toContain('冰岛冰川远足');
    const restarted = await boot();
    expect(restarted.ctx.cognitive.getAtom(old.id)?.accessCount).toBe(0);
    expect(await restarted.ctx.distiller.distill(scopeKey)).toMatchObject({ skipped: 'empty' });
  });
});

async function enrichImage(ctx: Context) {
  const image = await ctx.media.put({ ...scope, data: png, ext: 'png', mime: 'image/png', isAnimatedMeme: true });
  return (await ctx.media.enrich({ sha256: image.sha256, scopeKey, kind: 'vision' })).asset;
}

describe('独立表情策略', () => {
  const memories = [{ longTermEnabled: false }, { learningEnabled: false }, {}] as const;
  const memes = [{ memeCollectionEnabled: false, sendMemeEnabled: false, proactiveMemeEnabled: false }, { memeCollectionEnabled: false }, {}] as const;
  it.each(memories.flatMap((memory) => memes.map((media) => ({ memory, media }))))(
    '记忆 $memory × 表情 $media 都能实际收发消息', async ({ memory, media }) => {
      const { ctx, chat, send } = await boot(memory, media);
      await chat('基础对话组合验证');
      expect(send).toHaveBeenCalledOnce();
      expect(ctx.cognitive.recentAtoms(scopeKey)).toMatchObject([
        { content: '收到啦', meta: { source: 'reply.send' } }, { content: '基础对话组合验证' },
      ]);
    },
  );

  it('关闭全部表情功能不影响普通视觉、ASR、文件工具及聊天', async () => {
    const { ctx, tools, chat, llm } = await boot({ longTermEnabled: false }, {
      memeCollectionEnabled: false, memeAutoPromoteEnabled: false, sendMemeEnabled: false, proactiveMemeEnabled: false,
    });
    expect(tools).toContain('read_inbound_file');
    expect(tools.filter((name) => name.includes('meme'))).toEqual([]);
    const image = await enrichImage(ctx);
    expect(image).toMatchObject({ role: 'ephemeral', scopeKey, caption: '橘猫开心' });
    expect(() => ctx.media.setRole(image.sha256, 'meme')).toThrow(/收藏已关闭/);
    await expect(ctx.media.put({ ...scope, data: png, ext: 'png', role: 'meme' })).rejects.toThrow(/收藏已关闭/);
    const audio = await ctx.media.put({ ...scope, data: Buffer.from('RIFF0000WAVE'), ext: 'wav', mime: 'audio/wav' });
    expect((await ctx.media.enrich({ sha256: audio.sha256, scopeKey, kind: 'asr' })).asset.transcript).toBe('明天下午三点开会');
    const file = await ctx.media.put({ ...scope, data: Buffer.from('附件内容'), ext: 'txt', mime: 'text/plain', role: 'file' });
    const read = (target: 'optional:group:100' | 'optional:group:200') => ctx.pipeline.invokeTool('read_inbound_file', { assetId: file.sha256 }, groupEvent({ scopeKey: target }));
    expect(await read(scopeKey)).toContain('附件内容');
    await expect(read('optional:group:200')).rejects.toThrow();
    const digest = vi.spyOn(ctx.media, 'memeDigest');
    await chat('测试普通会话');
    expect(digest).not.toHaveBeenCalled();
    expect(llm.calls.at(-1)?.task).toBe('chat');
  });

  it('关闭自动入包后可由 Bot 管理员手动在群内收藏，群角色不授予权限', async () => {
    const { ctx, tools, dataDir } = await boot({}, { memeAutoPromoteEnabled: false, sendMemeEnabled: false });
    expect(tools).toContain('kernel_meme_save');
    expect(tools).not.toContain('send_meme');
    const image = await enrichImage(ctx);
    expect(image.role).toBe('ephemeral');
    const file = path.join(dataDir, 'example.png');
    fs.writeFileSync(file, png);
    const reply = vi.fn(async () => {});
    const event = groupEvent({ platform: 'optional', scopeKey, senderRole: 'owner', text: '/偷图', quoted: { images: [{ path: file }] }, reply });
    expect(await ctx.pipeline.handleControl(event)).toBe(true);
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('管理员'));
    expect(ctx.media.canSendAsMeme(image.sha256, viewer)).toBe(false);
    fs.writeFileSync(path.join(dataDir, 'admins.json'), JSON.stringify([{ platform: event.platform, uid: event.senderId }]));
    await expect(ctx.pipeline.invokeTool('kernel_meme_save', {}, event)).rejects.toThrow(/slash/);
    expect(await ctx.pipeline.handleControl(event)).toBe(true);
    expect(reply).toHaveBeenLastCalledWith(expect.stringContaining('当前会话可见'));
    expect(ctx.media.canSendAsMeme(image.sha256, viewer)).toBe(true);
    expect(ctx.media.canSendAsMeme(image.sha256, { ...viewer, scopeKey: 'optional:group:200' })).toBe(false);
  });

  it.each([true, false])('聊天发图和主动发图可独立开关：主动=%s', async (proactiveMemeEnabled) => {
    const first = await boot({ longTermEnabled: false });
    const image = await enrichImage(first.ctx);
    expect(image).toMatchObject({ role: 'meme', scopeKey, visibility: 'group_shared', reviewStatus: 'approved' });
    const { ctx, tools, chat, llm, send } = await boot({ longTermEnabled: false }, {
      memeCollectionEnabled: false, sendMemeEnabled: !proactiveMemeEnabled, proactiveMemeEnabled,
    });
    expect(tools.includes('send_meme')).toBe(!proactiveMemeEnabled);
    expect(tools).not.toContain('kernel_meme_save');
    const search = vi.spyOn(ctx.media, 'searchMemes');
    createProactiveConfigStore(ctx.storage.db).set(scopeKey, normalizeProactiveConfig({
      enabled: true, allowedScopes: [scopeKey], minScore: 0, interest: { enabled: true, topics: ['开心'] },
      actions: { allowMeme: true }, followUp: { enabled: false },
    }));
    ctx.cognitive.appendUtterance({ ...scope, authorId: 'u1', content: '橘猫开心' });
    expect(ctx.proactive).toBeDefined();
    const result = await ctx.proactive!.tick(Date.now());
    expect(search).toHaveBeenCalledTimes(proactiveMemeEnabled ? 1 : 0);
    expect(result).toMatchObject({ enqueued: 1, plans: [{ tier: proactiveMemeEnabled ? 'meme' : 'short_text' }] });
    expect(send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(
      proactiveMemeEnabled ? { images: [expect.any(String)] } : { text: '收到啦' },
    ));
    if (!proactiveMemeEnabled) {
      expect(await ctx.pipeline.invokeTool('send_meme', { mood: '开心' }, groupEvent({ scopeKey }))).toMatchObject({ images: [expect.any(String)] });
    }
    await chat('发个表情');
    expect(JSON.stringify(llm.calls.at(-1)?.messages).includes('表情包：当前可用')).toBe(!proactiveMemeEnabled);
  });
});
