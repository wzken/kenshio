import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fact, fixtureApiKey, greeting, models, query, reply, updatedReply } from './memory-fixture.mjs';

const project = `kenshio-memory-smoke-${randomBytes(6).toString('hex')}`;
const password = randomBytes(24).toString('hex');
const composeFile = fileURLToPath(new URL('./compose.yml', import.meta.url));
const emptyEnvFile = fileURLToPath(new URL('./empty.env', import.meta.url));
const owner = 'private:memory-owner';
const ownerScope = `web:${owner}`;
let baseUrl;
let modelUrl;
let token;

function compose(args, { capture = false, timeout = 120_000 } = {}) {
  const command = ['compose', '--env-file', emptyEnvFile, '-f', composeFile, '-p', project, ...args];
  const result = spawnSync('docker', command, {
    encoding: 'utf8',
    env: { ...process.env, WEBCHAT_SMOKE_PASSWORD: password },
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    timeout,
    killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker ${command.join(' ')} (${result.signal ?? 'exit'})`);
  return result.stdout?.trim();
}

async function json(url, options, expectedStatus = 200) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  assert.equal(response.status, expectedStatus, `${options?.method ?? 'GET'} ${url}: HTTP ${response.status} ${text}`);
  return JSON.parse(text);
}

function api(path, method = 'GET', body, expectedStatus = 200) {
  const headers = { Origin: baseUrl };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return json(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, expectedStatus);
}

async function startBot(recreate = false) {
  compose(['up', '-d', '--wait', '--wait-timeout', '90', ...(recreate ? ['--force-recreate', '--no-deps'] : []), 'bot']);
  baseUrl = `http://${compose(['port', 'bot', '5340'], { capture: true })}`;
  token = undefined;
  const auth = await api('/api/auth/login', 'POST', { password });
  assert.ok(auth.token, 'WebUI login must return a session token');
  token = auth.token;
  const sessions = await api('/api/ext/ext-webchat/sessions');
  assert.equal(sessions.defaults.allowObserveMemory, true, 'Real WebChat plugin must allow this fixture to write memory');
}

async function send(sessionId, text, expectedReply = reply, writeMemory = true) {
  const result = await api('/api/ext/ext-webchat/send', 'POST', {
    chatType: sessionId.split(':')[0], sessionId, text, writeMemory, skipMemory: !writeMemory,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.message.text, text);
  assert.ok(result.message.atomId, 'Expected persisted WebChat message ID');
  assert.deepEqual(result.replies.map(({ text }) => text), [expectedReply], 'WebChat must return the model reply');
  return result.message.atomId;
}

function readLedger() {
  return JSON.parse(compose(['exec', '-T', 'bot', 'node', '--disable-warning=ExperimentalWarning', '/smoke/read-ledger.mjs'], {
    capture: true, timeout: 10_000,
  }));
}

async function waitForDistillation(minimumSeq) {
  const deadline = Date.now() + 30_000;
  do {
    const ledger = readLedger();
    const cursor = ledger.cursors.find(({ scope_key }) => scope_key === ownerScope);
    if (cursor?.last_seq >= minimumSeq && ledger.claims.length > 0) return ledger;
    await delay(300);
  } while (Date.now() < deadline);
  assert.fail(`Scheduled distillation did not create a claim and advance the cursor past ${minimumSeq}: ${JSON.stringify(readLedger())}`);
}

const messagesText = (messages) => messages.map(({ content }) => content).join('\n');
const requests = () => json(`${modelUrl}/requests`);

async function assertRecall(sessionId, claim, expected) {
  const prior = (await requests()).length;
  await send(sessionId, query, expected ? fact.secret : 'I do not know.', false);
  const chatRequests = (await requests()).slice(prior).filter(({ model }) => model === models.chat);
  assert.equal(chatRequests.length, 1, 'Expected one new upstream chat request for the WebChat probe');
  const prompt = messagesText(chatRequests[0].messages);
  const recentHeader = '### 近期现场窗';
  const memoryHeader = '### 自动工作记忆';
  const currentHeader = '### 当前刺激';
  const recent = prompt.indexOf(recentHeader);
  const memory = prompt.indexOf(memoryHeader, recent + 1);
  const current = prompt.indexOf(currentHeader, memory + 1);
  assert.ok(recent >= 0 && memory > recent && current > memory, `Expected the working memory segments in upstream chat: ${prompt}`);
  assert.ok(prompt.slice(current).includes(query), 'Upstream prompt must contain the probe question');
  const recentText = prompt.slice(recent, memory);
  assert.ok(!recentText.includes(fact.secret), 'The private source must be outside the recent window');
  if (expected) {
    assert.ok(recentText.includes('Filler turn'), 'The owner must still have recent conversation history');
    assert.ok(prompt.slice(memory, current).includes(`[${claim.seq}] ${claim.content}`), 'Automatic memory must contain the exact distilled claim');
  } else {
    assert.ok(!prompt.includes(fact.secret), `Private fact leaked to ${sessionId}`);
  }
}

function assertClaim(ledger, source, coreBlocks) {
  assert.deepEqual(ledger.coreBlocks, coreBlocks, 'Scheduled distillation must preserve the complete core_blocks table');
  assert.equal(ledger.claims.length, 1, 'Only the durable preference should become a claim');
  const claim = ledger.claims[0];
  const { id, seq, ...fields } = claim;
  assert.ok(id && seq > source.seq);
  assert.deepEqual(fields, {
    scope_key: ownerScope, visibility: 'private', content: fact.claim, subject_key: fact.subjectKey, is_active: 1,
  });
  assert.deepEqual(ledger.evidence, [{
    src_id: claim.id, dst_id: source.id, scope_key: ownerScope, visibility: 'private',
  }], 'The claim must link to the exact private WebChat source utterance');
  return claim;
}

compose(['version']);
try {
  compose(['build', 'bot'], { timeout: 15 * 60_000 });
  compose(['run', '--rm', '--no-deps', '--entrypoint', 'node', 'bot', '/smoke/seed-webchat.mjs']);
  await startBot();
  modelUrl = `http://${compose(['port', 'fake-model', '8080'], { capture: true })}`;

  await api('/api/cognitive/core-blocks', 'PUT', {
    scopeKey: ownerScope, key: 'smoke-control', visibility: 'private', content: 'Manual smoke-test control block.',
  });
  const { coreBlocks } = readLedger();
  assert.equal(coreBlocks.length, 1, 'Expected a manually created control block');

  const sourceMessage = await send(owner, fact.source);
  const greetingMessage = await send(owner, greeting);
  const { utterances } = readLedger();
  const source = utterances.find(({ message_id }) => message_id === sourceMessage);
  const noise = utterances.find(({ message_id }) => message_id === greetingMessage);
  assert.ok(source && noise && noise.seq > source.seq, 'Expected both real WebChat messages in the ledger');
  assert.equal(source.scope_key, ownerScope);
  assert.equal(source.visibility, 'private');
  assert.ok(source.author_id);

  const claim = assertClaim(await waitForDistillation(noise.seq), source, coreBlocks);
  const evidencePath = `/api/cognitive/atoms/${encodeURIComponent(claim.id)}/evidence?scopeKey=`;
  const detail = await api(evidencePath + encodeURIComponent(ownerScope));
  assert.ok(detail.evidence.some(({ atomId, content, relation }) =>
    atomId === source.id && content === fact.source && relation === 'DERIVED_FROM'));
  await api(evidencePath + encodeURIComponent('web:private:memory-other'), 'GET', undefined, 403);
  const distillMessages = (await requests()).filter(({ model }) => model === models.distill).flatMap(({ messages }) =>
    messages.filter(({ role }) => role === 'user').map(({ content }) => content));
  assert.ok(distillMessages.some((text) => text.split('\n').some((line) =>
    line.startsWith(`[${source.seq}] `) && line.endsWith(` [用户] ${fact.source}`))), 'Scheduler must send the exact source sequence and role');
  assert.ok(distillMessages.every((text) => !text.split('\n').some((line) => line.startsWith(`[${noise.seq}] `))),
    'Scheduler must filter the greeting before requesting distillation');
  console.log(`Scheduled distillation created private claim ${claim.seq} from utterance ${source.seq}.`);

  for (let i = 1; i <= 26; i++) await send(owner, `Filler turn ${i}: ordinary unrelated conversation.`);
  await assertRecall(owner, claim, true);
  await assertRecall('private:memory-other', claim, false);
  await assertRecall('group:memory-other', claim, false);
  console.log('Automatic recall found the claim outside recent history and isolated it from other WebChat scopes.');

  const modelConfigPath = '/api/models/config';
  const { data: modelConfig } = await api(modelConfigPath);
  assert.equal(modelConfig.endpoints[0].apiKey, '__KENSHIO_KEEP__');
  assert.ok(!JSON.stringify(modelConfig).includes(fixtureApiKey));
  await api('/api/configs/endpoints.json', 'GET', undefined, 404);
  await api(modelConfigPath, 'PUT', { data: { endpoints: 'invalid' } }, 400);
  assert.deepEqual((await api(modelConfigPath)).data, modelConfig);
  modelConfig.roles.chat.primary = `smoke/${models.updatedChat}`;
  const saved = await api(modelConfigPath, 'PUT', { data: modelConfig });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.data, { ...modelConfig, schemaVersion: 3, overrides: {}, ignoredUids: [] });
  await send('private:model-config-check', 'Which model is serving this turn?', updatedReply, false);

  const firstContainer = compose(['ps', '-q', 'bot'], { capture: true });
  await startBot(true);
  const replacement = compose(['ps', '-q', 'bot'], { capture: true });
  assert.ok(firstContainer && replacement && firstContainer !== replacement, 'Restart must replace the bot container');
  assert.deepEqual(assertClaim(readLedger(), source, coreBlocks), claim, 'The existing claim must survive recreation');
  assert.deepEqual((await api(modelConfigPath)).data, saved.data);
  await send('private:model-config-check', 'Which model is serving after recreation?', updatedReply, false);
  console.log('Model configuration preserved masked credentials, activated immediately, and survived container recreation.');
  modelConfig.roles.chat.primary = `smoke/${models.chat}`;
  await api(modelConfigPath, 'PUT', { data: modelConfig });
  await assertRecall(owner, claim, true);
  await assertRecall('group:memory-other', claim, false);
  console.log('WebChat memory smoke passed after bot recreation with the same named volumes.');
} catch (error) {
  try {
    compose(['logs', '--no-color', '--tail', '100'], { timeout: 15_000 });
  } catch (logsError) {
    console.error(logsError);
  }
  throw error;
} finally {
  compose(['down', '--volumes', '--remove-orphans'], { timeout: 45_000 });
}
