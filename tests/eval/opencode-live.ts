import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { atomRows, groupEvent, privateEvent } from '../engine/live-harness.ts';
import { createPromptHarness } from './final-prompt-harness.ts';

const apiKey = process.env.KENSHIO_OPENCODE_GO_KEY;
const goBaseUrl = 'https://opencode.ai/inference/go/openai/v1';
const baseUrl = process.env.KENSHIO_OPENCODE_BASE_URL ?? goBaseUrl;
const model = process.env.KENSHIO_OPENCODE_MODEL ?? 'deepseek-v4.1-flash';
if (!process.env.KENSHIO_OPENCODE_BASE_URL && !apiKey) {
  throw new Error('Set KENSHIO_OPENCODE_GO_KEY or KENSHIO_OPENCODE_BASE_URL to run the live OpenCode check.');
}

const requests: Array<Array<{ role: string; content?: string }>> = [];
const upstream: Array<{ status: number; model?: string; billingSource?: string }> = [];
const sessions = { private: randomUUID(), group: randomUUID() };
let session = sessions.private;
const h = await createPromptHarness({
  baseUrl,
  ...(baseUrl === goBaseUrl && apiKey ? { apiKey } : {}),
  headers: { 'User-Agent': 'Kenshio/eval-live' },
}, async (input, init) => {
  const { messages } = JSON.parse(String(init?.body)) as { messages: (typeof requests)[number] };
  requests.push(messages);
  const headers = new Headers(init?.headers);
  headers.set('x-opencode-session', session);
  const response = await fetch(input, { ...init, headers, redirect: 'error' });
  const info: { status: number; model?: string; billingSource?: string } = { status: response.status };
  upstream.push(info);
  if (response.ok) {
    const body = await response.clone().json() as {
      model?: string;
      usage?: { opencode?: { billing_source?: string } };
      opencode?: { billing_source?: string };
    };
    info.model = body.model;
    info.billingSource = body.opencode?.billing_source ?? body.usage?.opencode?.billing_source;
  }
  return response;
}, model);

const oldCode = 'BLUEWHALE-701';
const newCode = 'EMBERFINCH-824';
const privateScope = 'qq:private:u1';
const groupScope = 'qq:group:100';

async function say(id: string, text: string, event = privateEvent) {
  const replyCount = h.delivered.length;
  const start = requests.length;
  const message = event({ messageId: id, text });
  session = message.chatType === 'group' ? sessions.group : sessions.private;
  await h.send(message);
  const trace = h.db.prepare('SELECT outcome, error FROM turn_traces ORDER BY rowid DESC LIMIT 1').get() as
    | { outcome: string; error: string | null }
    | undefined;
  assert.equal(trace?.outcome, 'committed', `${id}: ${trace?.error ?? trace?.outcome ?? 'no turn trace'}`);
  assert.equal(h.delivered.length, replyCount + 1, `${id}: expected one delivered reply`);
  const content = h.delivered[replyCount]?.content;
  const reply = (typeof content === 'string' ? content : content?.text)?.trim();
  assert.ok(reply, `${id}: expected a nonempty reply`);
  const wire = requests.slice(start);
  assert.ok(wire.length > 0, `${id}: expected an HTTP model request`);
  console.log(JSON.stringify({ turn: id, calls: wire.length, reply }));
  return { reply, wire };
}

try {
  const first = await say('save', `用 memory_save 保存事实“样品编号是 ${oldCode}”，subjectKey 设为“样品编号”。工具成功后回复“已登记”。`);
  const oldClaim = atomRows(h.db, privateScope).find(({ kind, content }) => kind === 'claim' && content.includes(oldCode));
  assert.ok(oldClaim, 'memory_save did not persist the original claim');
  assert.ok(first.wire.some((messages) => messages.some(({ role, content }) => role === 'tool' && content?.includes('记忆已保存'))));

  const recall = await say('recall', '上一轮你自己回复的话在「近期现场窗」标的是谁？样品编号是什么？按“说话人|编号”输出。');
  const recent = recall.wire[0]?.find(({ content }) => content?.startsWith('### 近期现场窗'))?.content;
  assert.ok(recent?.includes(`助手: ${first.reply.split('\n')[0]}`));
  assert.ok(recall.reply.includes(oldCode), 'live model did not recall the saved sample number');
  assert.match(recall.reply, /助手|栞汐/u, 'live model did not attribute its previous reply to itself');

  // Apply the control-plane correction to the synthetic ledger. Chat remains unprivileged.
  const effects = createEffectDispatcher({ db: h.db, platform: h.platform });
  const ledgerClaim = h.db.prepare('SELECT persona_id FROM atoms WHERE id = ?').get(oldClaim.id) as { persona_id: string | null };
  const [correction] = await effects.dispatch([{
    type: 'memory.supersede', scopeKey: privateScope, visibility: 'private', personaId: ledgerClaim.persona_id ?? undefined,
    subjectKey: '样品编号', targetAtomId: oldClaim.id, content: `样品编号是 ${newCode}`,
  }]);
  assert.ok(correction?.ok, correction?.error ?? 'Supersede did not commit');
  const revise = await say('revise', '请先用 memory_recall 查询“样品编号”的最新记录，再只输出当前编号。');
  const dynamic = revise.wire[0]?.find(({ content }) => content?.startsWith('### 自动工作记忆'))?.content;
  assert.ok(dynamic?.split('\n').some((line) => line.endsWith(`] 样品编号是 ${newCode}`)));
  assert.ok(!dynamic?.split('\n').some((line) => line.endsWith(`] ${oldClaim.content}`)));
  const recallToolReturn = revise.wire[1]?.find(({ role }) => role === 'tool')?.content;
  assert.ok(recallToolReturn?.includes(newCode), 'memory_recall did not return the superseding sample number');
  const superseded = h.db.prepare('SELECT is_active FROM atoms WHERE id = ?').get(oldClaim.id) as { is_active: number };
  assert.equal(superseded.is_active, 0, 'superseded claim remained active in the ledger');
  assert.ok(revise.reply.includes(newCode), 'live model did not use the superseding sample number');

  const current = await say('current', `我印象里原编号是 ${oldCode}，现在用的是哪个？只输出当前编号。`);
  assert.ok(current.reply.includes(newCode), 'live model did not resolve the current sample number');

  const group = await say('group', '这个群聊此前登记过样品编号吗？如果没有，请只回答“未登记”。', groupEvent);
  assert.ok(atomRows(h.db, groupScope).some(({ kind }) => kind === 'utterance'));
  assert.ok(!JSON.stringify(group.wire).includes(oldCode) && !JSON.stringify(group.wire).includes(newCode), 'Private sample codes entered the group prompt');
  assert.ok(group.reply.includes('未登记'), 'live model did not confirm that the private fact is absent from group memory');
  console.log(JSON.stringify({ model, requests: upstream, passedTurns: 5 }));
} finally {
  await h.close();
}
