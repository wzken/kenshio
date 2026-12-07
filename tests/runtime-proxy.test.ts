import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import * as storageSqlitePlugin from '../src/plugins/storage-sqlite/index.ts';
import * as researchPlugin from '../plugins/ext-research/index.ts';
import {
  configureSystemProxy,
  normalizeNoProxy,
  shouldBypassProxy,
  systemProxyFetch,
} from '../src/runtime/proxy.ts';

interface ListeningServer {
  server: http.Server;
  port: number;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  configureSystemProxy({ httpProxy: '' });
  while (cleanups.length > 0) await cleanups.pop()!();
});

function listen(server: http.Server): Promise<ListeningServer> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('failed to bind test server'));
        return;
      }
      cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
      resolve({ server, port: address.port });
    });
  });
}

async function createTarget(): Promise<ListeningServer> {
  const server = http.createServer((req, res) => {
    if (req.url === '/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'proxied response' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`direct:${req.url}`);
  });
  return listen(server);
}

async function createForwardProxy(): Promise<ListeningServer & { hits: number }> {
  const stats = { hits: 0 };
  const server = http.createServer((req, res) => {
    stats.hits += 1;
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400);
      res.end('absolute URL required');
      return;
    }
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers: req.headers,
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstream.once('error', (error) => {
      res.writeHead(502);
      res.end(error.message);
    });
    req.pipe(upstream);
  });
  server.on('connect', (req, clientSocket, head) => {
    stats.hits += 1;
    const [host, portRaw] = (req.url ?? '').split(':');
    const port = Number(portRaw);
    if (!host || !Number.isInteger(port)) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.once('error', () => clientSocket.destroy());
    clientSocket.once('error', () => upstream.destroy());
  });
  const listening = await listen(server);
  return { ...listening, get hits() { return stats.hits; } };
}

async function createTavilyTarget(): Promise<ListeningServer> {
  const server = http.createServer((req, res) => {
    if (req.url === '/search') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        results: [{ title: 'Proxied search result', url: 'https://example.com/proxied', content: 'search body' }],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  return listen(server);
}

describe('system proxy runtime wiring', () => {
  it('normalizes NO_PROXY values and matches domains, ports, IPs, CIDR, and wildcard octets', () => {
    expect(normalizeNoProxy([' ', '::1', '::1', 1, null, ' 10.* '])).toEqual(['::1', '10.*']);
    expect(shouldBypassProxy('http://localhost:5340/api', ['localhost'])).toBe(true);
    expect(shouldBypassProxy('http://api.internal:8080', ['api.internal:9090'])).toBe(false);
    expect(shouldBypassProxy('http://api.internal:8080', ['api.internal:8080'])).toBe(true);
    expect(shouldBypassProxy('http://api.example.com', ['example.com'])).toBe(true);
    expect(shouldBypassProxy('http://api.example.com', ['.example.com'])).toBe(true);
    expect(shouldBypassProxy('http://127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(shouldBypassProxy('http://[::1]:3000', ['::1'])).toBe(true);
    expect(shouldBypassProxy('http://10.20.30.40', ['10.*'])).toBe(true);
    expect(shouldBypassProxy('http://192.168.1.9', ['192.168.*'])).toBe(true);
    expect(shouldBypassProxy('http://172.16.8.1', ['172.16.0.0/12'])).toBe(true);
    expect(shouldBypassProxy('http://172.32.8.1', ['172.16.0.0/12'])).toBe(false);
    expect(shouldBypassProxy('http://[2001:db8::1]', ['2001:db8::/32'])).toBe(true);
    expect(shouldBypassProxy('https://outside.example', ['*.example.com'])).toBe(false);
  });

  it('sends default fetch traffic through the configured proxy', async () => {
    const target = await createTarget();
    const proxy = await createForwardProxy();
    expect(configureSystemProxy({
      httpProxy: `http://127.0.0.1:${proxy.port}`,
      noProxy: [],
    })).toBe(true);

    const response = await systemProxyFetch(`http://127.0.0.1:${target.port}/through-proxy`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('direct:/through-proxy');
    expect(proxy.hits).toBeGreaterThan(0);
  });

  it('honors noProxy and never contacts the proxy for bypassed hosts', async () => {
    const target = await createTarget();
    const proxy = await createForwardProxy();
    expect(configureSystemProxy({
      httpProxy: `http://127.0.0.1:${proxy.port}`,
      noProxy: ['127.0.0.1'],
    })).toBe(true);

    const response = await systemProxyFetch(`http://127.0.0.1:${target.port}/direct`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('direct:/direct');
    expect(proxy.hits).toBe(0);
  });

  it('applies the proxy at the llm-router fetch boundary when no fetch implementation is injected', async () => {
    const target = await createTarget();
    const proxy = await createForwardProxy();
    const ctx = new Context();
    try {
      await ctx.plugin(llmRouterPlugin, {
        __systemSettings: {
          httpProxy: `http://127.0.0.1:${proxy.port}`,
          noProxy: [],
        },
        retryCount: 0,
        endpointsConfig: {
          endpoints: [{
            id: 'local',
            protocol: 'openai',
            baseUrl: `http://127.0.0.1:${target.port}`,
            apiKey: 'proxy-test-key',
          }],
          roles: { chat: { primary: 'local/model' } },
        },
      } as never);
      const result = await ctx.llm.chat({
        task: 'chat',
        sessionId: 'proxy-test',
        systemPrompt: 'test',
        messages: [{ role: 'user', content: 'hello' }],
      });
      expect(result.text).toBe('proxied response');
      expect(proxy.hits).toBeGreaterThan(0);
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('applies the proxy to ext-research tools and honors noProxy without an injected fetch', async () => {
    const target = await createTavilyTarget();
    const proxy = await createForwardProxy();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-proxy-research-'));
    const ctx = new Context();
    const event = {
      platform: 'onebot',
      chatType: 'group',
      sessionId: 'group:proxy-research',
      groupId: 'proxy-research',
      senderId: 'u1',
      senderName: 'tester',
      isAtBot: true,
      isReplyToBot: false,
      text: 'search through proxy',
      reply: async () => {},
    } as const;
    try {
      await ctx.plugin(pipelinePlugin, {});
      await ctx.plugin(storageSqlitePlugin, {
        dataDir,
        dbPath: path.join(dataDir, 'memory.db'),
      });
      ctx.provide('webui', {
        registerPage: () => () => {},
        registerRoute: () => () => {},
        registerAction: () => () => {},
        registerAuthHook: () => () => {},
      } as never);
      expect(configureSystemProxy({ httpProxy: `http://127.0.0.1:${proxy.port}`, noProxy: [] })).toBe(true);
      await ctx.plugin({
        name: researchPlugin.name,
        inject: ['pipeline', 'storage'],
        apply: researchPlugin.apply,
      } as never, {
        deepseekEnabled: false,
        tavilyEnabled: true,
        tavilyApiKey: 'proxy-test-key',
        tavilyBaseUrl: `http://127.0.0.1:${target.port}`,
        searxngEnabled: false,
        bingEnabled: false,
        duckduckgoEnabled: false,
        generalOrder: 'tavily',
        techOrder: 'tavily',
        timeoutMs: 2_000,
      } as never);

      const first = String(await ctx.pipeline.invokeTool('web_search', { query: 'proxy probe' }, event as never));
      expect(first).toContain('Proxied search result');
      expect(proxy.hits).toBeGreaterThan(0);

      const proxiedHits = proxy.hits;
      expect(configureSystemProxy({
        httpProxy: `http://127.0.0.1:${proxy.port}`,
        noProxy: ['127.0.0.1'],
      })).toBe(true);
      const second = String(await ctx.pipeline.invokeTool('web_search', { query: 'bypass probe' }, event as never));
      expect(second).toContain('Proxied search result');
      expect(proxy.hits).toBe(proxiedHits);
    } finally {
      await ctx.root.fiber.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not install the same proxy configuration twice and rejects unsupported proxy protocols', () => {
    const config = { httpProxy: 'http://proxy.internal:8080', noProxy: ['localhost'] };
    expect(configureSystemProxy(config)).toBe(true);
    expect(configureSystemProxy(config)).toBe(true);
    expect(configureSystemProxy({ httpProxy: 'ftp://127.0.0.1:1080' })).toBe(false);
    expect(configureSystemProxy({ httpProxy: 'socks://127.0.0.1:1080' })).toBe(false);
    expect(configureSystemProxy({ httpProxy: 'socks5://127.0.0.1:1080' })).toBe(false);
    expect(configureSystemProxy({ httpProxy: 'not a url' })).toBe(false);
  });
});
