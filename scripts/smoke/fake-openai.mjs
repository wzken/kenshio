import { createServer } from 'node:http';
import { fact, fixtureApiKey, models, query, reply, updatedReply } from './memory-fixture.mjs';

const requests = [];
const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
const openAiResponse = { id: 'smoke-completion', created: 0 };

function complete(res, { model, stream }, content) {
  if (stream) {
    const frame = (choices, extra = {}) => `data: ${JSON.stringify({
      ...openAiResponse, object: 'chat.completion.chunk', model, choices, ...extra,
    })}\n\n`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(frame([{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }]));
    res.write(frame([{ index: 0, delta: {}, finish_reason: 'stop' }]));
    res.end(`${frame([], { usage })}data: [DONE]\n\n`);
  } else {
    res.end(JSON.stringify({
      ...openAiResponse,
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
    }));
  }
}

async function handle(req, res) {
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'GET' && req.url === '/requests') {
    res.end(JSON.stringify(requests));
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body || '{}');
  if (req.headers.authorization !== `Bearer ${fixtureApiKey}`) {
    res.writeHead(401).end(JSON.stringify({ error: 'Fixture authentication failed' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/embeddings' && data.model === models.embed) {
    const inputs = Array.isArray(data.input) ? data.input : [data.input];
    // The fixture needs a valid, deterministic vector. Claim matching is established by FTS.
    const embedding = [1, ...Array(1023).fill(0)];
    res.end(JSON.stringify({
      object: 'list', model: data.model, usage: { prompt_tokens: 12, total_tokens: 12 },
      data: inputs.map((_, index) => ({ object: 'embedding', index, embedding })),
    }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions' &&
      [models.chat, models.updatedChat, models.distill].includes(data.model)) {
    const { model, messages } = data;
    requests.push({ model, messages });
    if (model === models.updatedChat) {
      complete(res, data, updatedReply);
      return;
    }
    if (model === models.chat) {
      const current = messages.at(-1)?.content ?? '';
      const isRecallQuestion = current.slice(current.lastIndexOf('### 当前刺激')).includes(query);
      const answer = isRecallQuestion ? (current.includes(fact.claim) ? fact.secret : 'I do not know.') : reply;
      complete(res, data, answer);
      return;
    }
    const input = messages.find(({ role }) => role === 'user')?.content ?? '';
    const source = input.split('\n').find((line) => line.endsWith(` [用户] ${fact.source}`));
    const seq = source?.match(/^\[(\d+)\]/)?.[1];
    const claims = seq ? [{
      ref: 'new:1', content: fact.claim, subjectKey: fact.subjectKey, category: 'preference',
      confidence: 0.99, anchors: ['aurora', 'keyboard'], sourceSeqs: [Number(seq)],
    }] : [];
    complete(res, data, JSON.stringify({ claims, relations: [], supersedes: [] }));
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: `Unexpected upstream request ${req.method} ${req.url}` }));
}

createServer((req, res) => {
  void handle(req, res).catch((error) => {
    console.error(error);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(500);
    res.end(JSON.stringify({ error: 'Fixture failed to process request' }));
  });
}).listen(8080, '0.0.0.0');
