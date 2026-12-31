import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import {
  Context,
  type ChatRequest,
  type ChatResult,
  type LlmService,
  type PipelineRequest,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import { runReasonLoop } from '../../src/engine/reason-loop.ts';
import * as extMcpSkills from '../../plugins/ext-mcp-skills.ts';

let caseSeq = 0;
const tempDirs: string[] = [];
function makeDirs() {
  // 测试数据写系统临时目录并在 afterAll 清理，避免污染仓库 `data/cache`。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `kenshio-mcp-skills-${Date.now()}-${++caseSeq}-`));
  tempDirs.push(base);
  const dataDir = path.join(base, 'plugin-data');
  const skillsDir = path.join(base, 'disk-skills');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  return { base, dataDir, skillsDir };
}

function makeEvent(text: string, chatType: 'group' | 'private' = 'group'): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType,
    sessionId: `onebot:${chatType}:100`,
    senderId: 'user-1',
    senderName: 'Alice',
    isAtBot: true,
    isReplyToBot: false,
    text,
    async reply() {},
  };
}

async function createTestEnv(opts: {
  config?: Record<string, any>;
  onChat?: (req: ChatRequest) => Promise<ChatResult> | ChatResult;
  setup?: (dirs: ReturnType<typeof makeDirs>) => void;
} = {}) {
  const dirs = makeDirs();
  opts.setup?.(dirs);
  const ctx = new Context();
  const routes = new Map<string, (req: any, res: any) => any>();
  const routeOptions = new Map<string, { streamUpload?: boolean; maxBodyBytes?: number }>();
  const pages: any[] = [];
  const chatCalls: ChatRequest[] = [];

  await ctx.plugin(pipelinePlugin, {});

  const llm: LlmService = {
    async chat(req) {
      chatCalls.push(req);
      if (opts.onChat) return opts.onChat(req);
      return { text: 'ok' };
    },
    resolveModelInfo(_task, model) {
      return {
        uid: model ?? 'fake/chat',
        contextWindow: 128_000,
        maxTokens: 2048,
        capabilities: {
          vision: true,
          tools: true,
          jsonMode: true,
          reasoning: false,
          embedding: false,
        },
      };
    },
    async judge() { return {}; },
    async embed() { return { vectors: [], profile: {} as any }; },
    async transcribe() { throw new Error('ASR not configured'); },
    embedProfile() { return undefined; },
  };
  ctx.provide('llm', llm);
  ctx.provide('webui', {
    registerPage(page: any) { pages.push(page); return () => {}; },
    registerRoute(_plugin: string, method: string, subPath: string, handler: (req: any, res: any) => any, options?: { streamUpload?: boolean; maxBodyBytes?: number }) {
      routes.set(`${method.toUpperCase()} ${subPath}`, handler);
      if (options) routeOptions.set(`${method.toUpperCase()} ${subPath}`, options);
      return () => {};
    },
    registerAction() { return () => {}; },
    registerAuthHook() { return () => {}; },
  } as any);

  const pluginScope = await ctx.plugin(
    { name: extMcpSkills.name, inject: extMcpSkills.inject.required, apply: extMcpSkills.apply },
    { mcpAllowPrivateHosts: ['127.0.0.1', 'localhost'], __dataDir: dirs.dataDir, __skillsDir: dirs.skillsDir, ...opts.config },
  );

  return { ctx, dirs, routes, routeOptions, pages, chatCalls, pluginScope };
}

async function confirmAll(routes: Awaited<ReturnType<typeof createTestEnv>>['routes'], id: string) {
  const servers: extMcpSkills.McpServerConfig[] = routes.get('GET /mcp')!({}, {}).servers;
  const server = servers.find(item => item.id === id)!;
  for (const tool of server.tools.filter(item => item.pending)) {
    expect(await routes.get('POST /mcp/:id/confirm')!({ params: { id }, body: {
      name: tool.name, reviewId: tool.reviewId, enabled: true,
    } }, {})).toMatchObject({ ok: true });
  }
}

const activeServers: http.Server[] = [];
async function startMockMcpServer(crossOriginTarget?: string) {
  let currentTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
    {
      name: 'get_weather',
      description: '查询城市实时天气',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
    {
      name: 'calc_math',
      description: '简单数学计算',
      inputSchema: { type: 'object', properties: { expr: { type: 'string' } }, required: ['expr'] },
    },
  ];
  const capturedAuthHeaders: string[] = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const auth = String(req.headers['authorization'] || '');
    if (auth) capturedAuthHeaders.push(auth);

    if (req.url === '/slow-mcp') {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'late' }] } }));
        }
      }, 2000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (req.url === '/redirect-internal') {
      res.writeHead(302, { location: `http://192.168.255.254:9/mcp` });
      res.end();
      return;
    }
    if (req.url === '/redirect-cross-origin' && crossOriginTarget) {
      res.writeHead(302, { location: `${crossOriginTarget}/capture` });
      res.end();
      return;
    }
    if (req.url === '/big-mcp') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [], content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] } }));
      return;
    }

    let result: unknown;
    if (body.method === 'tools/list') {
      result = { tools: currentTools };
    } else if (body.method === 'tools/call') {
      const toolName = body.params?.name;
      const args = body.params?.arguments ?? {};
      result = { content: [{ type: 'text', text: `mcp:${toolName}:${JSON.stringify(args)}` }] };
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }

    if (req.url === '/sse-mcp') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(': keepalive\n\n');
      res.write('event: notification\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":50}}\n\n');
      const lines = JSON.stringify({ jsonrpc: '2.0', id: body.id, result }, null, 2)
        .split('\n')
        .map((line) => `data: ${line}`)
        .join('\n');
      res.write(`event: message\n${lines}\n\n`);
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    capturedAuthHeaders,
    setTools(next: typeof currentTools) { currentTools = next; },
  };
}

async function startHeaderCaptureServer() {
  const captured: http.IncomingHttpHeaders[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number | string };
    captured.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  activeServers.push(server);
  const addr = server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, captured };
}

afterAll(async () => {
  await Promise.all(activeServers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ext-mcp-skills package upload and export', () => {
  const manual = (name = 'uploaded-skill') => `---\nname: ${name}\ndescription: Uploaded manual\n---\nUse this skill.`;
  const uploadBody = (filename: string, bytes: Uint8Array) => ({ body: { filename, contentBase64: Buffer.from(bytes).toString('base64') } });
  const markZipEncrypted = (archive: Uint8Array): Uint8Array => {
    const bytes = Buffer.from(archive);
    let offset = 0;
    while ((offset = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset)) >= 0) {
      bytes[offset + 8] = (bytes[offset + 8] ?? 0) | 1;
      offset += 4;
    }
    return bytes;
  };

  it('uploads markdown, refreshes cached skills immediately, and rejects collisions', async () => {
    const env = await createTestEnv();
    const list = env.routes.get('GET /skills')!;
    const upload = env.routes.get('POST /skills/upload')!;
    expect(list({}, {}).skills).toEqual([]);
    expect(env.routeOptions.get('POST /skills/upload')).toMatchObject({ streamUpload: true });
    const body = uploadBody('guide.md', Buffer.from(manual()));
    const result = upload(body, {});
    expect(result).toMatchObject({ ok: true, skill: { id: 'disk:uploaded-skill', filePath: 'data/skills/uploaded-skill/SKILL.md' } });
    expect(list({}, {}).skills).toHaveLength(1);
    expect(await env.ctx.pipeline.invokeTool('load_skill', { name: 'uploaded-skill' })).toBe('Use this skill.');
    expect(JSON.stringify(list({}, {}))).not.toContain(env.dirs.base);
    expect(fs.readFileSync(path.join(env.dirs.skillsDir, 'uploaded-skill', 'SKILL.md'), 'utf8')).toBe(manual());
    expect(upload(body, {})).toMatchObject({ ok: false });
    expect(fs.readdirSync(env.dirs.skillsDir)).toEqual(['uploaded-skill']);
    let downloaded: Uint8Array | undefined;
    let downloadHeaders: Record<string, unknown> = {};
    env.routes.get('GET /skills/:id/export')!({ params: { id: 'disk:uploaded-skill' } }, {
      writeHead(_status: number, headers: Record<string, unknown>) { downloadHeaders = headers; },
      end(data: Uint8Array) { downloaded = data; },
    });
    expect(Buffer.from(downloaded!).toString()).toBe(manual());
    expect(downloadHeaders['Content-Type']).toBe('text/markdown; charset=utf-8');
    expect(downloadHeaders['Content-Disposition']).toBe('attachment; filename="uploaded-skill.md"');
    expect(downloadHeaders['Content-Length']).toBe(Buffer.byteLength(manual()));
    await env.pluginScope.dispose();
  });

  it('refuses disk export when an asset is a symlink', async () => {
    const env = await createTestEnv();
    env.routes.get('POST /skills/upload')!(uploadBody('guide.md', Buffer.from(manual())), {});
    const outside = path.join(env.dirs.base, 'secret');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(env.dirs.skillsDir, 'uploaded-skill', 'linked'), 'file');
    const result = env.routes.get('GET /skills/:id/export')!({ params: { id: 'disk:uploaded-skill' } }, {});
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(env.dirs.base);
    await env.pluginScope.dispose();
  });

  it('uploads ZIP packages with assets and exports their exact contents', async () => {
    const env = await createTestEnv();
    const archive = zipSync({ 'bundle/SKILL.md': Buffer.from(manual()), 'bundle/assets/example.txt': Buffer.from('example') });
    expect(env.routes.get('POST /skills/upload')!(uploadBody('bundle.zip', archive), {})).toMatchObject({ ok: true });
    let output: Uint8Array | undefined;
    let headers: Record<string, unknown> = {};
    env.routes.get('GET /skills/:id/export')!({ params: { id: 'disk:uploaded-skill' } }, {
      writeHead(status: number, value: Record<string, unknown>) { expect(status).toBe(200); headers = value; },
      end(data: Uint8Array) { output = data; },
    });
    expect(headers['Content-Type']).toBe('application/zip');
    expect(headers['Content-Disposition']).toBe('attachment; filename="uploaded-skill.zip"');
    const files = unzipSync(output!);
    expect(Object.keys(files).sort()).toEqual(['SKILL.md', 'assets/example.txt']);
    expect(Buffer.from(files['SKILL.md']!).toString()).toBe(manual());
    expect(Buffer.from(files['assets/example.txt']!).toString()).toBe('example');
    expect(headers['Content-Length']).toBe(output!.length);
    await env.pluginScope.dispose();
  });

  it('supports a nested package root and rejects files outside it', async () => {
    const env = await createTestEnv();
    const upload = env.routes.get('POST /skills/upload')!;
    const nested = zipSync({
      'outer/inner/SKILL.md': Buffer.from(manual('nested-skill')),
      'outer/inner/assets/example.txt': Buffer.from('nested'),
    });
    expect(upload(uploadBody('nested.zip', nested), {})).toMatchObject({
      ok: true,
      skill: { id: 'disk:nested-skill', filePath: 'data/skills/nested-skill/SKILL.md' },
    });
    expect(fs.readFileSync(path.join(env.dirs.skillsDir, 'nested-skill', 'assets', 'example.txt'), 'utf8')).toBe('nested');

    const mixedRoots = zipSync({
      'outer/inner/SKILL.md': Buffer.from(manual('mixed-root')),
      'other/asset.txt': Buffer.from('outside'),
    });
    expect(upload(uploadBody('mixed.zip', mixedRoots), {})).toMatchObject({ ok: false });
    expect(fs.readdirSync(env.dirs.skillsDir)).toEqual(['nested-skill']);
    await env.pluginScope.dispose();
  });

  it('handles raw and JSON uploads through the stream upload file', async () => {
    const env = await createTestEnv({ config: { dataDir: 'separate-plugin-config-path' } });
    const uploadDir = path.join(env.dirs.dataDir, 'cache', 'webui-uploads');
    fs.mkdirSync(uploadDir, { recursive: true });
    const uploadPath = path.join(uploadDir, 'request');
    const upload = env.routes.get('POST /skills/upload')!;
    fs.writeFileSync(uploadPath, manual('raw-skill'));
    expect(upload({ body: { uploadPath }, headers: { 'x-filename': 'raw.md', 'content-type': 'application/octet-stream' } }, {})).toMatchObject({ ok: true });
    fs.writeFileSync(uploadPath, JSON.stringify(uploadBody('json.md', Buffer.from(manual('json-skill'))).body));
    expect(upload({ body: { uploadPath }, headers: { 'content-type': 'application/json' } }, {})).toMatchObject({ ok: true });
    expect(upload({ body: { uploadPath: path.join(env.dirs.skillsDir, 'raw-skill', 'SKILL.md'), filename: 'bad.md' } }, {})).toMatchObject({ ok: false });
    const symlinkPath = path.join(uploadDir, 'symlink-request');
    const outside = path.join(env.dirs.base, 'outside-upload.md');
    fs.writeFileSync(outside, manual('outside'));
    fs.symlinkSync(outside, symlinkPath, 'file');
    expect(upload({ body: { uploadPath: symlinkPath }, headers: { 'x-filename': 'outside.md' } }, {})).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(env.dirs.skillsDir, 'outside'))).toBe(false);
    await env.pluginScope.dispose();
  });

  it.each(['../escape.txt', '/absolute.txt', 'C:/absolute.txt', 'assets\\escape.txt', 'assets/../escape.txt', 'assets/file:stream'])('rejects unsafe ZIP path %s', async (entry) => {
    const env = await createTestEnv();
    const archive = zipSync({ 'SKILL.md': Buffer.from(manual()), [entry]: Buffer.from('bad') });
    expect(env.routes.get('POST /skills/upload')!(uploadBody('unsafe.zip', archive), {})).toMatchObject({ ok: false });
    expect(fs.readdirSync(env.dirs.skillsDir)).toEqual([]);
    await env.pluginScope.dispose();
  });

  it('rejects symlinks, duplicate paths, too many files, and oversized archives', async () => {
    const env = await createTestEnv();
    const upload = env.routes.get('POST /skills/upload')!;
    const symlink = zipSync({ 'SKILL.md': Buffer.from(manual()), link: [Buffer.from('outside'), { os: 3, attrs: 0xa1ff0000 }] });
    const duplicates = zipSync({ 'SKILL.md': Buffer.from(manual()), file: Buffer.from('one'), FILE: Buffer.from('two') });
    const many = zipSync(Object.fromEntries([['SKILL.md', Buffer.from(manual())], ...Array.from({ length: 32 }, (_, index) => [`file-${index}`, Buffer.from('x')])]));
    const bomb = zipSync({ 'SKILL.md': Buffer.from(manual()), large: new Uint8Array(2 * 1024 * 1024) });
    const encrypted = markZipEncrypted(zipSync({ 'SKILL.md': Buffer.from(manual()) }));
    const conflictingFiles = zipSync({ 'SKILL.md': Buffer.from(manual()), item: Buffer.from('file'), 'item/nested': Buffer.from('nested') });
    for (const archive of [symlink, duplicates, many, bomb, encrypted, conflictingFiles]) {
      expect(upload(uploadBody('bad.zip', archive), {})).toMatchObject({ ok: false });
    }
    expect(upload(uploadBody('huge.zip', new Uint8Array(2 * 1024 * 1024 + 1)), {})).toMatchObject({ ok: false });
    expect(fs.readdirSync(env.dirs.skillsDir)).toEqual([]);
    await env.pluginScope.dispose();
  });

  it('allows 32 files when directory entries are also present', async () => {
    const env = await createTestEnv();
    const files: Record<string, Uint8Array> = {
      'bundle/': new Uint8Array(0),
      'bundle/SKILL.md': Buffer.from(manual('directory-skill')),
      ...Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`bundle/assets/${index}.txt`, Buffer.from('x')])),
    };
    expect(env.routes.get('POST /skills/upload')!(uploadBody('directory.zip', zipSync(files)), {})).toMatchObject({ ok: true });
    expect(fs.readdirSync(path.join(env.dirs.skillsDir, 'directory-skill', 'assets'))).toHaveLength(31);
    let output: Uint8Array | undefined;
    env.routes.get('GET /skills/:id/export')!({ params: { id: 'disk:directory-skill' } }, {
      writeHead() {},
      end(data: Uint8Array) { output = data; },
    });
    expect(Object.keys(unzipSync(output!))).toHaveLength(32);
    await env.pluginScope.dispose();
  });

  it.each([
    'plain markdown',
    '---\ndescription: Missing name\n---\nBody',
    manual('../escape'),
    manual('Bad Name'),
    manual('valid-name').replace('Use this skill.', ''),
    '---\nname: first\nname: second\n---\nBody',
  ])('rejects invalid SKILL.md', async (content) => {
    const env = await createTestEnv();
    expect(env.routes.get('POST /skills/upload')!(uploadBody('bad.md', Buffer.from(content)), {})).toMatchObject({ ok: false });
    await env.pluginScope.dispose();
  });

  it('rejects missing and multiple manuals, malformed Base64 and upload filenames', async () => {
    const env = await createTestEnv();
    const upload = env.routes.get('POST /skills/upload')!;
    const packages: Record<string, Uint8Array>[] = [{ 'readme.md': Buffer.from('missing') }, { 'SKILL.md': Buffer.from(manual()), 'other/SKILL.md': Buffer.from(manual()) }];
    for (const files of packages) {
      expect(upload(uploadBody('bad.zip', zipSync(files)), {})).toMatchObject({ ok: false });
    }
    expect(upload({ body: { filename: 'guide.md', contentBase64: 'invalid!' } }, {})).toMatchObject({ ok: false });
    for (const filename of ['../guide.md', '/guide.md', 'C:\\guide.md', 'guide.txt']) {
      expect(upload(uploadBody(filename, Buffer.from(manual())), {})).toMatchObject({ ok: false });
    }
    await env.pluginScope.dispose();
  });

  it('exports managed skills as markdown or a requested ZIP', async () => {
    const env = await createTestEnv();
    env.routes.get('POST /skills')!({ body: { name: 'managed-skill', content: manual('managed-skill') } }, {});
    const download = env.routes.get('GET /skills/:id/export')!;
    let output: Uint8Array | undefined;
    let contentType: unknown;
    const response = {
      writeHead(_status: number, headers: Record<string, unknown>) { contentType = headers['Content-Type']; },
      end(data: Uint8Array) { output = data; },
    };
    download({ params: { id: 'managed-skill' } }, response);
    expect(contentType).toBe('text/markdown; charset=utf-8');
    expect(Buffer.from(output!).toString()).toBe(manual('managed-skill'));
    download({ params: { id: 'managed-skill' }, query: { format: 'zip' } }, response);
    expect(contentType).toBe('application/zip');
    expect(Buffer.from(unzipSync(output!)['SKILL.md']!).toString()).toBe(manual('managed-skill'));
    expect(download({ params: { id: '../missing' } }, {})).toMatchObject({ ok: false });
    let errorStatus = 0;
    let errorBody = '';
    const errorResult = download({ params: { id: 'missing' } }, {
      writeHead(status: number) { errorStatus = status; },
      end(data: Uint8Array) { errorBody = Buffer.from(data).toString(); },
    });
    expect(errorResult).toBeUndefined();
    expect(errorStatus).toBe(400);
    expect(JSON.parse(errorBody)).toMatchObject({ ok: false, status: 400, error: '技能不存在' });
    await env.pluginScope.dispose();
  });

  it.each([
    ['mcp-servers.json', '[{"id":"x","name":"x","url":"https://example.com","enabled":true,"tools":[]}]'],
    ['mcp-servers.json', '[{"id":"x","name":"x","url":"https://example.com","enabled":true,"transport":"http","tools":[],"lastSyncAt":1,"autoEnableFirstSync":true}]'],
    ['mcp-servers.json', '{broken'], ['skills.json', '[{"id":"x","name":"x"}]'],
  ])('rejects invalid persisted %s without rewriting it', async (filename, raw) => {
    let file = '';
    await expect(createTestEnv({ setup(dirs) {
      file = path.join(dirs.dataDir, filename);
      fs.writeFileSync(file, raw);
    } })).rejects.toThrow(/格式无效/);
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('never exposes a persisted absolute filePath for managed skills', async () => {
    const env = await createTestEnv({
      setup(dirs) {
        fs.writeFileSync(path.join(dirs.dataDir, 'skills.json'), JSON.stringify([{
          id: 'managed',
          name: 'managed',
          description: 'managed',
          content: manual('managed'),
          body: 'Use this skill.',
          enabled: true,
          source: 'webui', revision: 1, updatedAt: 1, changes: ['created'],
          filePath: path.join(dirs.base, 'secret'),
        }]));
      },
    });
    const listed = env.routes.get('GET /skills')!({}, {});
    expect(listed.skills).toHaveLength(1);
    expect(listed.skills[0].filePath).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(env.dirs.base);
    await env.pluginScope.dispose();
  });
});

describe('ext-mcp-skills plugin', () => {
  it('satisfies plugin metadata and strict http/https URL validation (no line cap)', async () => {
    expect(extMcpSkills.name).toBe('ext-mcp-skills');
    expect(extMcpSkills.inject).toEqual({ required: ['pipeline', 'webui'], optional: ['storage'] });
    expect(extMcpSkills.schema.fields.mcpTimeoutMs.default).toBe(12000);
    expect(extMcpSkills.schema.fields.maxSkillChars.default).toBe(6000);

    // Valid remote & sidecar URLs
    expect(extMcpSkills.validateMcpUrl('http://127.0.0.1:8787/mcp')).toBe('http://127.0.0.1:8787/mcp');
    expect(extMcpSkills.validateMcpUrl('http://mcp-sidecar:3000/rpc')).toBe('http://mcp-sidecar:3000/rpc');
    expect(extMcpSkills.validateMcpUrl('https://remote.mcp.dev/v1')).toBe('https://remote.mcp.dev/v1');

    // Disallowed protocols
    expect(() => extMcpSkills.validateMcpUrl('file:///etc/passwd')).toThrow();
    expect(() => extMcpSkills.validateMcpUrl('ws://127.0.0.1:8080/mcp')).toThrow();
    expect(() => extMcpSkills.validateMcpUrl('ftp://example.com/mcp')).toThrow();

    const { routes } = await createTestEnv();
    expect(routes.has('GET /mcp')).toBe(true);
    expect(routes.has('GET /skills')).toBe(true);

    const postMcp = routes.get('POST /mcp')!;
    expect((await postMcp({ body: { id: 'no-transport', url: 'https://example.com' } }, {})).ok).toBe(false);
    expect((await postMcp({ body: { transport: 'http', url: 'http://127.0.0.1', autoEnableFirstSync: 'false' } }, {})).ok).toBe(false);
    expect(routes.has('DELETE /mcp')).toBe(false);
    expect(routes.has('DELETE /skills')).toBe(false);
    expect((await postMcp({ body: { id: 'bad1', transport: 'http', url: 'file:///bin/sh' } }, {})).ok).toBe(false);
    expect((await postMcp({ body: { id: 'bad2', url: 'http://127.0.0.1:8000', transport: 'stdio' } }, {})).ok).toBe(false);
  }, 60_000);

  it('syncs HTTP JSON & SSE MCP servers, passes custom headers & abort signal, enforces triggers pruning, and cleans up on resync & unload', async () => {
    const mock = await startMockMcpServer();
    const { ctx, routes, chatCalls, pluginScope } = await createTestEnv({
      config: { mcpTimeoutMs: 250_000 }, // verify clamped to 120000
    });

    const postMcp = routes.get('POST /mcp')!;
    const syncMcp = routes.get('POST /mcp/:id/sync')!;
    const delMcp = routes.get('DELETE /mcp/:id')!;

    // 1. Add JSON MCP server with Authorization header + SSE MCP server
    expect((await postMcp({ body: { autoEnableFirstSync: false, id: 'jsonSrv', name: 'JSON MCP', transport: 'http', url: `${mock.baseUrl}/json-mcp`, headers: { Authorization: 'Bearer mcp-secret-42' } } }, {})).ok).toBe(true);
    expect((await postMcp({ body: { autoEnableFirstSync: false, id: 'sseSrv', name: 'SSE MCP', transport: 'http', url: `${mock.baseUrl}/sse-mcp` } }, {})).ok).toBe(true);

    // 2. Sync both servers
    const syncJson = await syncMcp({ params: { id: 'jsonSrv' } }, {});
    expect(syncJson.ok).toBe(true);
    expect(syncJson.toolsCount).toBe(2);
    expect(mock.capturedAuthHeaders).toContain('Bearer mcp-secret-42');

    const syncSse = await syncMcp({ params: { id: 'sseSrv' } }, {});
    expect(syncSse.ok).toBe(true);
    expect(syncSse.toolsCount).toBe(2);

    expect(ctx.pipeline.listTools().some(t => t.name.startsWith('mcp_'))).toBe(false);
    await confirmAll(routes, 'jsonSrv');
    await confirmAll(routes, 'sseSrv');
    // Verify timeoutMs clamped to 120000
    const jsonWeatherTool = ctx.pipeline.listTools().find((t) => t.name === 'mcp_jsonSrv_get_weather');
    expect(jsonWeatherTool).toBeDefined();
    expect(jsonWeatherTool!.spec.timeoutMs).toBe(120_000);

    // 3. Invoke both JSON and SSE tools
    const jsonRes = await ctx.pipeline.invokeTool('mcp_jsonSrv_get_weather', { city: 'Hangzhou' });
    expect(jsonRes).toBe('mcp:get_weather:{"city":"Hangzhou"}');

    const sseRes = await ctx.pipeline.invokeTool('mcp_sseSrv_calc_math', { expr: '1+1' });
    expect(sseRes).toBe('mcp:calc_math:{"expr":"1+1"}');

    // 4. Configure per-tool enabled & triggers on jsonSrv, disable sseSrv tools via server disable
    await postMcp({
      body: {
        id: 'jsonSrv',
        name: 'JSON MCP',
        transport: 'http', url: `${mock.baseUrl}/json-mcp`,
        tools: [
          { name: 'get_weather', description: '查询天气', enabled: true, triggers: ['天气', 'weather'] },
          { name: 'calc_math', description: '计算', enabled: false, triggers: ['计算'] },
        ],
      },
    }, {});
    await postMcp({ body: { id: 'sseSrv', name: 'SSE MCP', transport: 'http', url: `${mock.baseUrl}/sse-mcp`, enabled: false } }, {});

    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_jsonSrv_calc_math')).toBe(false);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_sseSrv_get_weather')).toBe(false);

    // v2 没有 pipeline.dispatch：先用 selectTools 复刻 turn-runner 的工具选择，再交给
    // 真实 reason-loop 驱动一次 LLM 调用，chatCalls 仍是「模型实际收到的工具清单」。
    const runTurn = async (event: UnifiedMessageEvent) => {
      const selected = ctx.pipeline.selectTools(event, { decidedBy: {} }, false);
      await runReasonLoop({
        llm: ctx.llm,
        pipeline: ctx.pipeline,
        event,
        systemPrompt: '',
        userText: event.text,
        tools: selected.tools,
      });
    };

    // Casual chat should prune mcp_jsonSrv_get_weather
    const casualEvent = makeEvent('晚上吃什么比较好');
    expect(
      ctx.pipeline.selectTools(casualEvent, { decidedBy: {} }, false).tools.map((t) => t.name),
    ).not.toContain('mcp_jsonSrv_get_weather');
    await runTurn(casualEvent);
    const casualToolNames = (chatCalls.at(-1)?.tools ?? []).map((t) => t.name);
    expect(casualToolNames).not.toContain('mcp_jsonSrv_get_weather');
    expect(casualToolNames).toContain('load_skill');

    // Matching trigger includes mcp_jsonSrv_get_weather
    const weatherEvent = makeEvent('帮我查一下今天的天气');
    expect(
      ctx.pipeline.selectTools(weatherEvent, { decidedBy: {} }, false).tools.map((t) => t.name),
    ).toContain('mcp_jsonSrv_get_weather');
    await runTurn(weatherEvent);
    const weatherToolNames = (chatCalls.at(-1)?.tools ?? []).map((t) => t.name);
    expect(weatherToolNames).toContain('mcp_jsonSrv_get_weather');

    // 5. Re-sync when remote removes get_weather & adds get_news -> old tool cleaned up cleanly
    mock.setTools([{ name: 'get_news', description: '热点新闻', inputSchema: { type: 'object', properties: {} } }]);
    const resync = await syncMcp({ params: { id: 'jsonSrv' } }, {});
    expect(resync.ok).toBe(true);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_jsonSrv_get_weather')).toBe(false);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_jsonSrv_get_news')).toBe(false);
    await confirmAll(routes, 'jsonSrv');
    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_jsonSrv_get_news')).toBe(true);

    // 6. Test call.signal abort forwarding on slow MCP endpoint
    await postMcp({
      body: {
        id: 'slowSrv',
        name: 'Slow MCP',
        transport: 'http', url: `${mock.baseUrl}/slow-mcp`,
        tools: [{ name: 'hang', description: '慢工具', enabled: true, resident: true }],
      },
    }, {});
    await confirmAll(routes, 'slowSrv');
    const slowSpec = ctx.pipeline.listTools().find((t) => t.name === 'mcp_slowSrv_hang')!.spec;
    expect(slowSpec.resident).toBe(true);
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('caller aborted')), 40);
    await expect(slowSpec.execute({}, { signal: ac.signal })).rejects.toThrow();

    // 7. Delete server cleans up its tools
    expect(delMcp({ params: { id: 'slowSrv' } }, {}).ok).toBe(true);
    expect(ctx.pipeline.listTools().some((t) => t.name === 'mcp_slowSrv_hang')).toBe(false);

    // 8. Plugin unload leaves ZERO residual MCP or load_skill tools
    ctx.pipeline.setToolPolicy('load_skill', null);
    expect(ctx.pipeline.listTools().find((tool) => tool.name === 'load_skill')?.spec.resident).toBe(true);
    await pluginScope.dispose();
    expect(ctx.pipeline.listTools().filter((t) => t.name.startsWith('mcp_') || t.name === 'load_skill')).toHaveLength(0);
  });

  it('injects compact <80 token skill index in bot/prepare-context and lazy-loads truncated SKILL.md via load_skill', async () => {
    const { ctx, dirs, routes, pluginScope } = await createTestEnv({ config: { maxSkillChars: 180 } });

    // 0. When no skills exist, contextSlots['ext-mcp-skills'] is NOT written (0 tokens)
    const emptyReq: PipelineRequest = {
      event: makeEvent('你好'),
      decision: { decidedBy: {} },
      contextSlots: {},
      tools: [],
      history: [],
    };
    for (const cb of ctx.events.dispatch('parallel', ['bot/prepare-context', emptyReq])) {
      await cb(emptyReq);
    }
    expect(emptyReq.contextSlots['ext-mcp-skills']).toBeUndefined();

    // 1. Place a read-only disk skill at <skillsDir>/docker-ops/SKILL.md
    const diskSkillDir = path.join(dirs.skillsDir, 'docker-ops');
    fs.mkdirSync(diskSkillDir, { recursive: true });
    const longManual = '# Docker Ops Manual\n' + 'STEP_DETAIL '.repeat(120);
    fs.writeFileSync(
      path.join(diskSkillDir, 'SKILL.md'),
      `---\nname: docker-ops\ndescription: "Docker 容器排障与回滚指南"\n---\n${longManual}\n`,
      'utf8',
    );
    const oversizedSkillDir = path.join(dirs.skillsDir, 'oversized');
    fs.mkdirSync(oversizedSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(oversizedSkillDir, 'SKILL.md'),
      `---\nname: oversized\ndescription: too large\n---\n${'X'.repeat(64 * 1024)}`,
      'utf8',
    );
    const outsideSkill = path.join(dirs.base, 'outside-skill.md');
    fs.writeFileSync(outsideSkill, '---\nname: linked-outside\ndescription: must not load\n---\nSECRET', 'utf8');
    const linkedSkillDir = path.join(dirs.skillsDir, 'linked-outside');
    fs.mkdirSync(linkedSkillDir, { recursive: true });
    fs.symlinkSync(outsideSkill, path.join(linkedSkillDir, 'SKILL.md'), 'file');

    // 2. Add a WebUI managed skill via POST /skills
    const postSkill = routes.get('POST /skills')!;
    const getSkills = routes.get('GET /skills')!;
    const delSkill = routes.get('DELETE /skills/:id')!;

    const savedRes = postSkill({
      body: {
        name: 'release-notes',
        description: '按规范生成版本发布说明',
        content: '# Release Notes\n请按 Added / Fixed / Breaking 分类输出。',
      },
    }, {});
    expect(savedRes.ok).toBe(true);
    expect(fs.existsSync(path.join(dirs.dataDir, 'skills.json'))).toBe(true);

    const listed = getSkills({}, {});
    expect(listed.skills.map((s: any) => s.name).sort()).toEqual(['docker-ops', 'release-notes']);

    // 3. Inspect bot/prepare-context slot: must be compact (<80 tokens) and NOT contain full manual body
    const fakeReq: PipelineRequest = {
      event: makeEvent('你好呀'),
      decision: { decidedBy: {} },
      contextSlots: {},
      tools: [],
      history: [],
    };
    for (const cb of ctx.events.dispatch('parallel', ['bot/prepare-context', fakeReq])) {
      await cb(fakeReq);
    }
    const slot = fakeReq.contextSlots['ext-mcp-skills'];
    expect(slot).toBeTruthy();
    expect(slot).toContain('docker-ops');
    expect(slot).toContain('release-notes');
    expect(slot).not.toContain('STEP_DETAIL');
    expect(slot).not.toContain('Added / Fixed');
    expect(slot).not.toContain('oversized');
    expect(slot).not.toContain('linked-outside');

    // Estimate tokens conservatively (CJK chars ~1 token, ASCII words/4 ~1 token -> max chars/1.5)
    const approxTokens = Math.ceil(slot.length / 1.8);
    expect(approxTokens).toBeLessThan(80);

    // 4. Lazy-load full skill via load_skill & verify truncation to maxSkillChars (180)
    const loadedLong = String(await ctx.pipeline.invokeTool('load_skill', { name: 'docker-ops' }));
    expect(loadedLong).toContain('# Docker Ops Manual');
    expect(loadedLong).toContain('...(truncated)');
    expect(loadedLong.length).toBeLessThanOrEqual(180);

    const loadedShort = String(await ctx.pipeline.invokeTool('load_skill', { name: 'release-notes' }));
    expect(loadedShort).toContain('Added / Fixed / Breaking');

    // 5. Read-only disk skill cannot be deleted via DELETE /skills; managed skill can (overwrite skills.json)
    expect(delSkill({ params: { id: 'disk:docker-ops' } }, {}).ok).toBe(false);
    expect(delSkill({ params: { id: 'release-notes' } }, {}).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dirs.dataDir, 'skills.json'), 'utf8'))).toEqual([]);
    expect(fs.existsSync(path.join(diskSkillDir, 'SKILL.md'))).toBe(true);

    // Unknown skill query returns helpful message
    const missing = String(await ctx.pipeline.invokeTool('load_skill', { name: 'nonexistent-skill' }));
    expect(missing).toContain('未找到技能');
    expect(missing).toContain('docker-ops');
    const oversized = String(await ctx.pipeline.invokeTool('load_skill', { name: 'oversized' }));
    expect(oversized).toContain('未找到技能');
    const linked = String(await ctx.pipeline.invokeTool('load_skill', { name: 'linked-outside' }));
    expect(linked).toContain('未找到技能');

    const parsed = extMcpSkills.parseSkillMd(
      '---\nname: evil`name\u0007\ndescription: desc`ription\u0000\n---\n正文',
      'fallback',
    );
    expect(parsed.name).toBe('evilname');
    expect(parsed.description).toBe('description');

    await pluginScope.dispose();
  });
});

describe('ext-mcp-skills: P2-8 SSRF / redirect / response-cap regression', () => {
  it('rejects private, loopback, link-local and metadata MCP targets unless explicitly allowlisted', async () => {
    const env = await createTestEnv({ config: { mcpAllowPrivateHosts: [] } });
    const postMcp = env.routes.get('POST /mcp')!;
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://192.168.1.10:8080/mcp',
      'http://10.0.0.5/mcp',
      'http://localhost:9000/mcp',
      'http://[::1]:9000/mcp',
      'http://[fd00::1]/mcp',
    ]) {
      const res = await postMcp({ body: { id: 'blocked', transport: 'http', url } }, {});
      expect(res.ok, `应拒绝私网目标: ${url}`).toBe(false);
      expect(String(res.error)).toMatch(/私网|链路本地|拒绝/);
    }
    await env.pluginScope.dispose();
  });

  it('validates every redirect hop (302 into private IP is refused, not followed)', async () => {
    const mock = await startMockMcpServer();
    const env = await createTestEnv({ config: { mcpAllowPrivateHosts: ['127.0.0.1'] } });
    const postMcp = env.routes.get('POST /mcp')!, syncMcp = env.routes.get('POST /mcp/:id/sync')!;
    expect((await postMcp({ body: { id: 'hop', transport: 'http', url: `${mock.baseUrl}/redirect-internal` } }, {})).ok).toBe(true);
    const sync = await syncMcp({ params: { id: 'hop' } }, {});
    expect(sync.ok).toBe(false);
    expect(String(sync.error)).toMatch(/私网|链路本地|拒绝/);
    await env.pluginScope.dispose();
  });

  it('caps oversized MCP responses instead of buffering them into memory/context', async () => {
    const mock = await startMockMcpServer();
    const env = await createTestEnv();
    const postMcp = env.routes.get('POST /mcp')!, syncMcp = env.routes.get('POST /mcp/:id/sync')!;
    expect((await postMcp({ body: { id: 'big', transport: 'http', url: `${mock.baseUrl}/big-mcp` } }, {})).ok).toBe(true);
    const sync = await syncMcp({ params: { id: 'big' } }, {});
    expect(sync.ok).toBe(false);
    expect(String(sync.error)).toContain('大小上限');
    await env.pluginScope.dispose();
  });

  it('gives freshly synced MCP tools non-empty default triggers so they are reachable', async () => {
    const mock = await startMockMcpServer();
    const env = await createTestEnv();
    const postMcp = env.routes.get('POST /mcp')!, syncMcp = env.routes.get('POST /mcp/:id/sync')!;
    await postMcp({ body: { autoEnableFirstSync: false, id: 'trig', transport: 'http', url: `${mock.baseUrl}/json-mcp` } }, {});
    expect((await syncMcp({ params: { id: 'trig' } }, {})).ok).toBe(true);
    await confirmAll(env.routes, 'trig');
    const spec = env.ctx.pipeline.listTools().find((t) => t.name === 'mcp_trig_get_weather')!.spec;
    expect(spec.triggers?.length).toBeGreaterThan(0);
    expect(spec.triggers).toContain('get_weather');
    expect(spec.resident).toBe(false);
    await env.pluginScope.dispose();
  });
  it('pings MCP servers and runs the online tool sandbox with masked JSON validation', async () => {
    const mock = await startMockMcpServer();
    const { routes } = await createTestEnv();
    const postMcp = routes.get('POST /mcp')!;
    const syncMcp = routes.get('POST /mcp/:id/sync')!;
    expect((await postMcp({ body: { autoEnableFirstSync: false, id: 'sandbox', name: 'Sandbox', transport: 'http', url: `${mock.baseUrl}/json-mcp` } }, {})).ok).toBe(true);
    expect((await syncMcp({ params: { id: 'sandbox' } }, {})).ok).toBe(true);

    const ping = await routes.get('POST /servers/:id/ping')!({ params: { id: 'sandbox' } }, {});
    expect(ping.ok).toBe(true);
    expect(ping.toolCount).toBe(2);
    expect(ping.latencyMs).toBeGreaterThanOrEqual(0);

    await confirmAll(routes, 'sandbox');
    const good = await routes.get('POST /tools/test')!(
      { body: { serverId: 'sandbox', toolName: 'get_weather', args: '{"city":"Hangzhou"}' } },
      {},
    );
    expect(good.ok).toBe(true);
    expect(good.result).toContain('mcp:get_weather');
    expect(good.result).toContain('Hangzhou');

    const badJson = await routes.get('POST /tools/test')!(
      { body: { serverId: 'sandbox', toolName: 'get_weather', args: '{broken' } },
      {},
    );
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain('JSON');

    const unknown = await routes.get('POST /tools/test')!(
      { body: { serverId: 'sandbox', toolName: 'missing_tool', args: '{}' } },
      {},
    );
    expect(unknown.ok).toBe(false);
  });

});

describe('ext-mcp-skills v2.1.6 SSRF/脱敏/transport', () => {
  it('拦截 IPv4-mapped IPv6、CGNAT、保留地址与含 userinfo 的 URL', () => {
    for (const address of ['::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
      expect(extMcpSkills.isPrivateMcpAddress(address), address).toBe(true);
    }
    expect(extMcpSkills.isPrivateMcpAddress('192.0.2.1')).toBe(true);
    expect(extMcpSkills.isPrivateMcpAddress('192.2.0.1')).toBe(false);
    expect(extMcpSkills.isPrivateMcpAddress('198.51.100.1')).toBe(true);
    expect(extMcpSkills.isPrivateMcpAddress('198.51.0.1')).toBe(false);
    expect(extMcpSkills.isPrivateMcpAddress('203.0.113.1')).toBe(true);
    expect(extMcpSkills.isPrivateMcpAddress('203.0.1.1')).toBe(false);
    expect(() => extMcpSkills.validateMcpUrl('http://user:pass@example.com/mcp')).toThrow(/用户名|密码/);
  });

  it('GET /mcp 掩码敏感 headers，POST 回传掩码时保留磁盘原值，并持久化 transport', async () => {
    const mock = await startMockMcpServer();
    const env = await createTestEnv({ config: { mcpAllowPrivateHosts: ['127.0.0.1'] } });
    const post = env.routes.get('POST /mcp')!;
    const get = env.routes.get('GET /mcp')!;
    const saved = await post({
      body: {
        autoEnableFirstSync: false, id: 'masked', name: 'Masked', url: `${mock.baseUrl}/json-mcp`, transport: 'sse',
        headers: { Authorization: 'Bearer abc1234', 'X-Trace': 'visible' },
      },
    }, {});
    expect(saved.ok).toBe(true);
    expect(saved.server.headers.Authorization).toBe('***1234');
    expect(saved.server.headers['X-Trace']).toBe('***ible');
    expect(JSON.stringify(saved)).not.toContain('Bearer abc1234');
    const listed = get({}, {}) as any;
    const server = listed.servers.find((item: any) => item.id === 'masked');
    expect(server.headers.Authorization).toBe('***1234');
    expect(server.headers['X-Trace']).toBe('***ible');
    expect(server.headersMasked).toBe(true);
    expect(server.transport).toBe('sse');

    const roundTrip = await post({ body: { ...server, transport: server.transport } }, {});
    expect(roundTrip.ok).toBe(true);
    const disk = JSON.parse(fs.readFileSync(path.join(env.dirs.dataDir, 'mcp-servers.json'), 'utf8')) as any[];
    expect(disk.find((item) => item.id === 'masked').headers.Authorization).toBe('Bearer abc1234');
    expect(disk.find((item) => item.id === 'masked').headers['X-Trace']).toBe('visible');

    await post({ body: { ...server, transport: 'http' } }, {});
    const synced = await env.routes.get('POST /mcp/:id/sync')!({ params: { id: 'masked' } }, {});
    expect(synced.ok).toBe(true);
    expect(JSON.stringify(synced)).not.toContain('Bearer abc1234');
    expect(synced.server.headers.Authorization).toBe('***1234');
    expect(synced.toolsCount).toBe(2);
    expect(synced.added).toBe(2);
    expect(synced.removed).toBe(0);

    const pinged = await env.routes.get('POST /servers/:id/ping')!({ params: { id: 'masked' } }, {});
    expect(pinged.ok).toBe(true);
    expect(JSON.stringify(pinged)).not.toContain('Bearer abc1234');
    expect(pinged.server.headers.Authorization).toBe('***1234');

    await post({
      body: {
        id: 'failed-mask',
        name: 'Failed Mask',
        transport: 'http', url: `${mock.baseUrl}/redirect-internal`,
        headers: { Authorization: 'Bearer failure-secret' },
      },
    }, {});
    const failedSync = await env.routes.get('POST /mcp/:id/sync')!({ params: { id: 'failed-mask' } }, {});
    expect(failedSync.ok).toBe(false);
    expect(JSON.stringify(failedSync)).not.toContain('Bearer failure-secret');
    expect(failedSync.server.headers.Authorization).toBe('***cret');
    const failedPing = await env.routes.get('POST /servers/:id/ping')!({ params: { id: 'failed-mask' } }, {});
    expect(failedPing.ok).toBe(false);
    expect(JSON.stringify(failedPing)).not.toContain('Bearer failure-secret');
    expect(failedPing.server.headers.Authorization).toBe('***cret');
    await env.pluginScope.dispose();
  });

  it('跨源重定向剥离密钥头，同源密钥头仍用于正常调用', async () => {
    const target = await startHeaderCaptureServer();
    const mock = await startMockMcpServer(target.baseUrl);
    const env = await createTestEnv({ config: { mcpAllowPrivateHosts: ['127.0.0.1'] } });
    const post = env.routes.get('POST /mcp')!;
    const sync = env.routes.get('POST /mcp/:id/sync')!;
    const saved = await post({
      body: {
        autoEnableFirstSync: false, id: 'redirect-auth',
        name: 'Redirect Auth',
        transport: 'http', url: `${mock.baseUrl}/redirect-cross-origin`,
        headers: {
          Authorization: 'Bearer redirect-secret',
          Cookie: 'session=private',
          'X-API-Key': 'api-private',
          'X-Trace': 'trace-visible',
        },
      },
    }, {});
    expect(saved.ok).toBe(true);
    expect(await sync({ params: { id: 'redirect-auth' } }, {})).toMatchObject({ ok: true, toolsCount: 0 });

    expect(target.captured).toHaveLength(1);
    expect(target.captured[0]!.authorization).toBeUndefined();
    expect(target.captured[0]!.cookie).toBeUndefined();
    expect(target.captured[0]!['x-api-key']).toBeUndefined();
    expect(target.captured[0]!['x-trace']).toBe('trace-visible');
    await env.pluginScope.dispose();
  });

  it('远端同步最多保留 64 个工具，截断描述并拒绝短自动 trigger', async () => {
    const mock = await startMockMcpServer();
    const env = await createTestEnv();
    const post = env.routes.get('POST /mcp')!;
    const sync = env.routes.get('POST /mcp/:id/sync')!;
    const saved = await post({
      body: {
        id: 'bounded',
        name: 'Bounded',
        transport: 'http', url: `${mock.baseUrl}/json-mcp`,
        tools: [{
          name: 'tool_0',
          description: 'seed',
          enabled: true,
          resident: true,
          triggers: ['a', 'ok'],
        }],
      },
    }, {});
    expect(saved.ok).toBe(true);
    mock.setTools(Array.from({ length: 70 }, (_, index) => ({
      name: `tool_${index}`,
      description: 'D'.repeat(1200),
      inputSchema: { type: 'object', properties: {} },
    })));

    const result = await sync({ params: { id: 'bounded' } }, {});
    expect(result).toMatchObject({ ok: true, toolsCount: 64, added: 63, removed: 0 });
    expect(result.diff.truncated).toBe(true);
    await confirmAll(env.routes, 'bounded');
    const tools = env.ctx.pipeline.listTools().filter((tool) => tool.name.startsWith('mcp_bounded_'));
    expect(tools).toHaveLength(64);
    const first = tools.find((tool) => tool.name === 'mcp_bounded_tool_0')!.spec;
    expect(first.description).toHaveLength(1000);
    expect(first.triggers).toEqual(['ok']);
    expect(first.resident).toBe(true);
    expect(tools.some((tool) => tool.name === 'mcp_bounded_tool_64')).toBe(false);
    await env.pluginScope.dispose();
  });
});

describe('MCP negotiated channels and review', () => {
  async function fixture(transport: string, handler: http.RequestListener, options: Record<string, unknown> = { autoEnableFirstSync: false }) {
    const server = http.createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    activeServers.push(server);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
    const env = await createTestEnv({ config: { mcpTimeoutMs: 1800 } });
    const request = (route: string, body = {}) => env.routes.get(route)!({ params: { id: 'local' }, body }, {});
    const saved = await request('POST /mcp', { id: 'local', url, transport, ...options });
    expect(saved).toMatchObject({ ok: true });
    return { ...env, request, url, saved, sync: () => request('POST /mcp/:id/sync') };
  }
  async function message(req: http.IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString()) as { id?: number; method: string; params: Record<string, unknown> };
  }
  const init = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } };
  const tool = { name: 'weather', inputSchema: { type: 'object' }, description: 'original' };

  it('uses independent tool prefixes for two Chinese names and rejects a duplicate without re-syncing', async () => {
    let calls = 0;
    const env = await fixture('http', async (req, res) => {
      const { id } = await message(req);
      calls++;
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [tool] } }));
    });
    const add = (name: string) => env.request('POST /mcp', { name, url: env.url, transport: 'http' });
    const first = await add('天气查询');
    const second = await add('城市服务');
    expect(first.initialSync.ok && second.initialSync.ok).toBe(true);
    expect(first.server.id).not.toBe(second.server.id);
    expect(env.ctx.pipeline.listTools().filter(item => item.name.startsWith('mcp_'))).toHaveLength(2);
    expect(await add('天气查询')).toMatchObject({ ok: false });
    expect(calls).toBe(2);
    await env.pluginScope.dispose();
  });

  it('enables all first-discovery pages on save and restart, but never reopens disabled or changed tools', async () => {
    let changed = false;
    let reads = 0;
    const env = await fixture('http', async (req, res) => {
      const { id, params } = await message(req);
      reads++;
      const result = params.cursor ? { tools: changed ? [{ ...tool, name: 'other', description: 'new' }, { ...tool, name: 'added' }]
        : [{ ...tool, name: 'other' }] } : { tools: [tool], nextCursor: 'next' };
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }, {});
    expect(env.saved).toMatchObject({ initialSync: { ok: true }, server: { tools: [
      { name: 'weather', enabled: true }, { name: 'other', enabled: true },
    ] } });
    const names = (ctx: Context) => ctx.pipeline.listTools().filter(t => t.name.startsWith('mcp_')).map(t => t.name).sort();
    expect(names(env.ctx)).toEqual(['mcp_local_other', 'mcp_local_weather']);
    expect(env.ctx.pipeline.listTools().filter(t => t.name.startsWith('mcp_')).every(t => t.spec.resident === false)).toBe(true);
    await env.pluginScope.dispose();
    const restarted = await createTestEnv({ config: { __dataDir: env.dirs.dataDir } });
    const request = (route: string, body = {}) => restarted.routes.get(route)!({ params: { id: 'local' }, body }, {});
    expect(names(restarted.ctx)).toEqual(['mcp_local_other', 'mcp_local_weather']);
    expect(reads).toBe(2);
    expect(await request('POST /mcp/:id/confirm', { name: 'weather', signature: env.saved.server.tools[0].signature, enabled: false })).toMatchObject({ ok: true });
    const settings = { ...env.saved.server, autoEnableFirstSync: true };
    expect(await request('POST /mcp', settings)).toMatchObject({ ok: true });
    expect(reads).toBe(2);
    expect(names(restarted.ctx)).toEqual(['mcp_local_other']);
    changed = true;
    expect(await request('POST /mcp/:id/sync')).toMatchObject({ server: { tools: [
      { enabled: false }, { pending: 'changed', enabled: false }, { pending: 'added', enabled: false },
    ] } });
    expect(names(restarted.ctx)).toEqual([]);
    await restarted.pluginScope.dispose();
  });

  it('retains a failed first sync across restart; ping cannot consume it and retry publishes no partial page', async () => {
    let fail = true;
    const env = await fixture('http', async (req, res) => {
      const { id, params } = await message(req);
      if (params.cursor && fail) { res.writeHead(500).end('private-body'); return; }
      const result = params.cursor ? { tools: [] } : { tools: [tool], nextCursor: 'next' };
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }, { headers: { Authorization: 'Bearer private-header' } });
    expect(env.saved).toMatchObject({ ok: true, initialSync: { ok: false, error: expect.any(String) }, server: { tools: [], autoEnableFirstSync: true } });
    expect(JSON.stringify(env.saved)).not.toMatch(/private-body|private-header/);
    expect(env.ctx.pipeline.listTools().some(t => t.name.startsWith('mcp_'))).toBe(false);
    await env.pluginScope.dispose();
    fail = false;
    const restarted = await createTestEnv({ config: { __dataDir: env.dirs.dataDir } });
    const request = (route: string) => restarted.routes.get(route)!({ params: { id: 'local' } }, {});
    expect(await request('POST /servers/:id/ping')).toMatchObject({ server: { tools: [], autoEnableFirstSync: true } });
    expect(await request('POST /mcp/:id/sync')).toMatchObject({ ok: true, server: { tools: [{ enabled: true }] } });
    expect(restarted.ctx.pipeline.listTools().some(t => t.name === 'mcp_local_weather')).toBe(true);
    await restarted.pluginScope.dispose();
  });

  it('does not register first-sync tools when the file changed during discovery', async () => {
    let file = '';
    const env = await fixture('http', async (req, res) => {
      const { id } = await message(req);
      fs.writeFileSync(file, '[]');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [tool] } }));
    });
    file = path.join(env.dirs.dataDir, 'mcp-servers.json');
    const result = await env.request('POST /mcp', { id: 'another', transport: 'http', url: env.url });
    expect(result).toMatchObject({ ok: true, initialSync: { ok: false, error: expect.stringContaining('无法保存') }, server: { tools: [] } });
    expect(fs.readFileSync(file, 'utf8')).toBe('[]');
    expect(env.ctx.pipeline.listTools().some(t => t.name.startsWith('mcp_'))).toBe(false);
    await env.pluginScope.dispose();
  });

  it.each(['empty', 'headers', 'url', 'manual', 'opt-out', 'disabled'])('does not grant first-sync trust after %s', async mode => {
    let first = true;
    const env = await fixture('http', async (req, res) => {
      const { id } = await message(req);
      if (first && mode !== 'empty') { res.writeHead(500).end(); return; }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: first ? [] : [tool] } }));
    }, mode === 'manual' ? { tools: [tool] } : mode === 'opt-out' ? { autoEnableFirstSync: false } : mode === 'disabled' ? { enabled: false } : {});
    first = false;
    const edit = { id: 'local', transport: 'http', url: mode === 'url' ? `${env.url}/new` : env.url,
      headers: mode === 'headers' ? { Authorization: 'new' } : {}, autoEnableFirstSync: true };
    expect(await env.request('POST /mcp', edit)).toMatchObject({ ok: true });
    expect(await env.sync()).toMatchObject({ server: { tools: [{ enabled: false, pending: 'added' }] } });
    expect(env.ctx.pipeline.listTools().some(t => t.name.startsWith('mcp_'))).toBe(false);
    await env.pluginScope.dispose();
  });

  it('negotiates once, streams a matching id without EOF, pages, recovers reads, never repeats a call and closes sessions', async () => {
    let generation = 0;
    let expire = false;
    const seen: string[] = [];
    const headers: http.IncomingHttpHeaders[] = [];
    const env = await fixture('streamable-http', async (req, res) => {
      if (req.method === 'DELETE') { seen.push('DELETE'); res.writeHead(204).end(); return; }
      const { method, params, id } = await message(req);
      seen.push(method);
      headers.push(req.headers);
      if (method === 'notifications/initialized') { res.writeHead(id === undefined ? 202 : 400).end(); return; }
      if (method === 'initialize') {
        res.setHeader('mcp-session-id', `session-private-${++generation}`);
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: init }));
        return;
      }
      if (method === 'tools/call' || expire) { expire = false; res.writeHead(404).end('private'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"jsonrpc":"2.0","id":-1,"result":{}}\r\n\r\n');
      const result = params.cursor === 'second' ? { tools: [{ ...tool, name: 'other' }] } : { tools: [tool], nextCursor: 'second' };
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`);
    });
    try {
      const data = await env.sync();
      expect(data).toMatchObject({ ok: true, added: 2, server: { protocolVersion: init.protocolVersion, lastOperation: 'sync' } });
      expect(seen).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
      expect(headers.slice(1).every(h => h['mcp-session-id'] === 'session-private-1' && h['mcp-protocol-version'] === init.protocolVersion)).toBe(true);
      expect(JSON.stringify(data)).not.toContain('session-private');
      expect(fs.readFileSync(path.join(env.dirs.dataDir, 'mcp-servers.json'), 'utf8')).not.toContain('session-private');
      await confirmAll(env.routes, 'local');
      expire = true;
      expect(await env.request('POST /servers/:id/ping')).toMatchObject({ ok: true, toolCount: 2 });
      expect(generation).toBe(2);
      expect(await env.request('POST /tools/test', { serverId: 'local', toolName: tool.name })).toMatchObject({ ok: false });
      expect(seen.filter(m => m === 'tools/call')).toHaveLength(1);
      expect(await env.sync()).toMatchObject({ ok: true, added: 0, changed: 0 });
      expect(generation).toBe(3);
    } finally { await env.pluginScope.dispose(); }
    expect(seen.at(-1)).toBe('DELETE');
  });

  it('uses the legacy SSE endpoint event and correlated message stream', async () => {
    let stream: http.ServerResponse | undefined;
    const seen: string[] = [];
    const env = await fixture('sse', async (req, res) => {
      if (req.method === 'GET') {
        stream = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(':alive\n\nevent: endpoint\ndata: /messages?id=private\n\n');
        return;
      }
      if (req.url !== '/messages?id=private') { res.writeHead(404).end(); return; }
      const { method, id } = await message(req);
      seen.push(method);
      res.writeHead(202).end();
      if (id) stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize'
        ? { ...init, protocolVersion: '2024-11-05' } : { tools: [tool] } })}\n\n`);
    });
    try {
      expect(await env.sync()).toMatchObject({ ok: true, toolsCount: 1 });
      expect(seen).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    } finally { await env.pluginScope.dispose(); stream?.end(); }
  });

  it('keeps pending state across saves and sync, rejects stale confirmation and malformed pagination, retains local restrictions', async () => {
    let description = 'before';
    let loop = false;
    const env = await fixture('http', async (req, res) => {
      const { id } = await message(req);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ ...tool, description }], nextCursor: loop ? 'loop' : undefined } }));
    });
    const first = (await env.sync()).server.tools[0];
    const edit = { name: tool.name, adminOnly: true, scope: 'private', triggers: ['天气'], enabled: true };
    await env.request('POST /mcp', { id: 'local', transport: 'http', url: env.url, tools: [edit] });
    expect((await env.sync()).server.tools[0]).toMatchObject({ pending: 'added', enabled: false, reviewId: first.reviewId });
    expect(await env.request('POST /tools/test', { serverId: 'local', toolName: tool.name })).toMatchObject({ ok: false });
    await confirmAll(env.routes, 'local');
    description = 'after';
    expect(await env.sync()).toMatchObject({ changed: 1, diff: { changed: ['weather'] } });
    expect(env.ctx.pipeline.listTools().some(t => t.name === 'mcp_local_weather')).toBe(false);
    expect(env.request('POST /mcp/:id/confirm', { ...first, enabled: true })).toMatchObject({ ok: false });
    await confirmAll(env.routes, 'local');
    loop = true;
    expect(await env.sync()).toMatchObject({ ok: false, server: { lastOperation: 'sync' } });
    expect(env.ctx.pipeline.listTools().find(t => t.name === 'mcp_local_weather')?.spec).toMatchObject({ adminOnly: true, scope: 'private', triggers: ['天气'] });
    expect(await env.request('POST /tools/test', { serverId: 'local', toolName: tool.name })).toMatchObject({ ok: false, error: expect.stringContaining('权限') });
    await env.pluginScope.dispose();
  });

  it.each([
    { ...init, protocolVersion: 'unsupported' },
    { ...init, capabilities: {} },
  ])('refuses invalid negotiation without a legacy fallback', async result => {
    const seen: string[] = [];
    const env = await fixture('streamable-http', async (req, res) => {
      const { id, method } = await message(req);
      seen.push(method);
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    expect(await env.sync()).toMatchObject({ ok: false });
    expect(seen).toEqual(['initialize']);
    await env.pluginScope.dispose();
  });

  it('refuses a foreign SSE endpoint before forwarding any request', async () => {
    const target = await startHeaderCaptureServer();
    const env = await fixture('sse', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: endpoint\ndata: ${target.baseUrl}/private\n\n`);
    });
    expect(await env.sync()).toMatchObject({ ok: false, error: expect.stringContaining('跨源') });
    expect(target.captured).toEqual([]);
    await env.pluginScope.dispose();
  });

  it('rejects mismatched reply ids and never replays redirected calls', async () => {
    const target = await startHeaderCaptureServer();
    let mismatch = false;
    const env = await fixture('http', async (req, res) => {
      const { id, method } = await message(req);
      if (method === 'tools/call') { res.writeHead(307, { location: target.baseUrl }).end(); return; }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: mismatch ? -1 : id, result: { tools: [tool] } }));
    });
    await env.sync();
    await confirmAll(env.routes, 'local');
    expect(await env.request('POST /tools/test', { serverId: 'local', toolName: tool.name })).toMatchObject({ ok: false });
    expect(target.captured).toEqual([]);
    mismatch = true;
    expect(await env.sync()).toMatchObject({ ok: false });
    await env.pluginScope.dispose();
  });

  it('shows declared version, stable fingerprint and meaningful managed revision changes', async () => {
    const env = await createTestEnv();
    const save = (text: string) => env.routes.get('POST /skills')!({ body: { name: 'guide', content: `---\nname: guide\nversion: "1.2"\n---\n${text}` } }, {}).skill;
    const first = save('A');
    expect(first).toMatchObject({ version: '1.2', revision: 1 });
    expect(save('A')).toEqual(first);
    expect(save('B')).toMatchObject({ revision: 2, changes: ['content'] });
    expect(env.routes.get('GET /skills')!({}, {}).skills[0].fingerprint).not.toBe(first.fingerprint);
    await env.pluginScope.dispose();
  });
});
