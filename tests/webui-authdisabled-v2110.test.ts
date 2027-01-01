import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type WebuiService } from '../src/contracts.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as webuiPlugin from '../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
import * as extTts from '../plugins/ext-tts.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * AUTH-V2110：`authDisabled=true` 的统一 fail-closed 层。
 *
 * 审计 Top-1 的 4×P0 + 2×P1：无鉴权模式下 `/api/ext/*`、Studio 与主控制台写接口
 * 全部匿名可写。这里验证主分发器的统一拦截，以及正常登录态零影响。
 */
describe('AUTH-V2110 authDisabled 集中式 fail-closed', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  const writeRoutes: Array<[string, string, string]> = [
    ['ext-maintenance', 'POST', '/backup'],
    ['ext-maintenance', 'POST', '/totp/setup'],
    ['ext-maintenance', 'DELETE', '/backups/old.tar.gz'],
    ['ext-maintenance', 'POST', '/backups/old.tar.gz/verify'],
    ['ext-command-mgr', 'POST', '/policy'],
    ['ext-command-mgr', 'POST', '/reset/demo_tool'],
    ['ext-knowledge-base', 'POST', '/search'],
    ['ext-knowledge-base', 'POST', '/test-search'],
    ['ext-knowledge-base', 'DELETE', '/docs/1'],
    ['ext-cron', 'POST', '/jobs'],
    ['ext-cron', 'PUT', '/jobs/1'],
    ['ext-cron', 'DELETE', '/jobs/1'],
    ['ext-cron', 'POST', '/jobs/1/run'],
    ['ext-persona-evolve', 'POST', '/personas'],
    ['ext-persona-evolve', 'POST', '/personas/p1/default'],
    ['ext-persona-evolve', 'POST', '/personas/unbind'],
    ['ext-persona-evolve', 'POST', '/proposals/p1/decide'],
    ['ext-qq-notify', 'POST', '/requests/r1/handle'],
    ['ext-qq-notify', 'POST', '/actions/pending/p1/decide'],
    ['ext-qq-notify', 'PUT', '/sense-config'],
    ['ext-research', 'POST', '/calls/clear'],
    ['ext-research', 'POST', '/try'],
    ['ext-subagent', 'POST', '/background/test-job/cancel'],
  ];

  const sensitiveReads: Array<[string, string]> = [
    ['ext-maintenance', '/backups/kenshio-2026.tar.gz'],
    ['ext-maintenance', '/diagnostics'],
    ['ext-knowledge-base', '/search'],
    ['ext-knowledge-base', '/test-search'],
    ['ext-persona-evolve', '/personas'],
    ['ext-subagent', '/background'],
    ['ext-webchat', '/file'],
    ['ext-webchat', '/sessions'],
    ['ext-webchat', '/stream/private:session'],
    ['future-extension', '/overview'],
  ];

  async function setup(opts: { authDisabled: boolean }) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-auth-v2110-'));
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'plugins', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'public', 'index.html'), '<html><body>UI</body></html>', 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'admins.json'),
      JSON.stringify([{ platform: 'onebot', uid: '10001' }]),
      'utf8',
    );

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir,
      safeMode: false,
      registerSignalHandlers: false,
    });
    await ctx.plugin(pipelinePlugin, {});

    let port = 0;
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir: tempRoot, dataDir });
    await ctx.plugin(webuiPlugin, {
      rootDir: tempRoot,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      ...(opts.authDisabled ? { authDisabled: true } : { password: 'test-pass-123' }),
      onListening: (value) => {
        port = value;
      },
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 直接向 webui 服务登记代表各插件套件的路由（根上下文无法归属，按保守放行）。
    const webui = ctx.get('webui') as WebuiService | undefined;
    expect(webui).toBeTruthy();
    const ok = (): { ok: boolean } => ({ ok: true });
    for (const [plugin, method, subPath] of writeRoutes) {
      webui!.registerRoute(plugin, method, subPath, ok);
    }
    for (const [plugin, subPath] of sensitiveReads) {
      webui!.registerRoute(plugin, 'GET', subPath, () => ({ ok: true, data: 'sensitive' }));
    }
    let token = '';
    if (!opts.authDisabled) {
      const login = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-pass-123' }),
      });
      expect(login.status).toBe(200);
      token = ((await login.json()) as { token: string }).token;
    }
    const headers = (): Record<string, string> =>
      token
        ? { 'X-Kenshio-Token': token, Origin: baseUrl, 'Content-Type': 'application/json' }
        : { Origin: baseUrl, 'Content-Type': 'application/json' };
    return { ctx, baseUrl, dataDir, token, headers };
  }

  it('V2110-AUTH-01: authDisabled=true 时插件写路由与高敏感读一律 403', async () => {
    const { baseUrl, headers } = await setup({ authDisabled: true });
    for (const [plugin, method, subPath] of writeRoutes) {
      const res = await fetch(`${baseUrl}/api/ext/${plugin}${subPath}`, {
        method,
        headers: headers(),
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
      });
      const body = (await res.json()) as { error?: string };
      expect(res.status, `${method} ${plugin}${subPath}`).toBe(403);
      expect(body.error).toContain('无鉴权模式');
    }
    for (const [plugin, subPath] of sensitiveReads) {
      const res = await fetch(`${baseUrl}/api/ext/${plugin}${subPath}`, { headers: headers() });
      expect(res.status, `GET ${plugin}${subPath}`).toBe(403);
    }
    const status = await fetch(`${baseUrl}/api/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ pages: [], routeOwners: [] });
    const authStatus = await fetch(`${baseUrl}/api/auth/status`);
    expect(authStatus.status).toBe(200);
    expect(await authStatus.json()).toEqual({ authenticated: true, authDisabled: true });
  });

  it('V2110-AUTH-02: authDisabled=true 时 Studio 与主控制台写接口 403，敏感读同样拒绝', async () => {
    const { baseUrl, headers, dataDir } = await setup({ authDisabled: true });
    const adminBefore = fs.readFileSync(path.join(dataDir, 'admins.json'), 'utf8');
    const cases: Array<[string, string]> = [
      ['POST', '/api/auth/login'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/logs'],
      ['GET', '/api/logs/stream'],
      ['GET', '/api/media/assets'],
      ['GET', '/api/admins'],
      ['GET', '/api/models/config'],
      ['PUT', '/api/admins'],
      ['PUT', '/api/system'],
      ['POST', '/api/system/restart'],
      ['POST', '/api/models/sources'],
      ['PUT', '/api/models/roles'],
      ['PUT', '/api/models/endpoints'],
      ['PUT', '/api/models/catalog'],
      ['POST', '/api/plugins/demo.ts/toggle'],
      ['POST', '/api/plugins/demo.ts/config'],
      ['POST', '/api/plugins/demo/removal-preview'],
      ['POST', '/api/plugins/demo/uninstall'],
      ['PATCH', '/api/plugins/ext-workspace/workspace-access'],
      ['POST', '/api/cognitive/claims'],
      ['PUT', '/api/cognitive/core-blocks'],
      ['DELETE', '/api/cognitive/members'],
      ['POST', '/api/cognitive/recall'],
      ['POST', '/api/cognitive/traces/t1/fork'],
      ['POST', '/api/media/prune'],
      ['POST', '/api/media/batch'],
      ['PATCH', `/api/media/assets/${'a'.repeat(64)}`],
      ['POST', '/api/media/import'],
      ['GET', '/api/media/export'],
      ['GET', '/api/media/export/?all=1&confirmAll=1'],
      ['GET', '/api/media/%65xport?all=1'],
      ['GET', '/api/ext/ext-maintenance/diagnostics/'],
      ['GET', '/api/ext/ext-maintenance/%64iagnostics'],
      ['GET', '/api/ext/ext-maintenance/%2Fdiagnostics'],
      ['GET', '/api/ext/ext-tts/voices?sync=1'],
      ['GET', '/api/ext/ext-tts/%76oices/11111111-1111-4111-8111-111111111111/%73ample/'],
      ['POST', '/api/cognitive/recall-lab'],
      ['GET', '/api/cognitive/memory-guide'], ['POST', '/api/cognitive/memory-guide'],
      ['GET', '/api/cognitive/memory-quality'], ['POST', '/api/cognitive/memory-quality'],
      ['GET', '/api/cognitive/memory-maintenance'], ['POST', '/api/cognitive/memory-maintenance'],
      ['GET', '/api/cognitive/connection'], ['POST', '/api/cognitive/connection'],
      ['GET', '/api/cognitive/care'], ['POST', '/api/cognitive/care'],
      ['GET', '/api/cognitive/retention'], ['PUT', '/api/cognitive/retention'],
      ['GET', '/api/cognitive/dream-center'], ['POST', '/api/cognitive/dream-center'],
      ['GET', '/api/cognitive/memory-cost'], ['GET', '/api/cognitive/memory-eval'], ['POST', '/api/cognitive/memory-eval'],
    ];
    for (const [method, url] of cases) {
      const res = await fetch(`${baseUrl}${url}`, {
        method,
        headers: headers(),
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect(res.status, `${method} ${url}`).toBe(403);
    }
    // 被拒的请求绝不能落盘：管理员白名单保持原样。
    expect(fs.readFileSync(path.join(dataDir, 'admins.json'), 'utf8')).toBe(adminBefore);
  });

  it('V2110-AUTH-03: 正常登录态会话的写路由与敏感读全部照常通过', async () => {
    const { baseUrl, headers } = await setup({ authDisabled: false });
    for (const [plugin, method, subPath] of writeRoutes) {
      const res = await fetch(`${baseUrl}/api/ext/${plugin}${subPath}`, {
        method,
        headers: headers(),
        ...(method === 'DELETE' ? {} : { body: '{}' }),
      });
      expect(res.status, `${method} ${plugin}${subPath}`).toBe(200);
    }
    for (const [plugin, subPath] of sensitiveReads) {
      const res = await fetch(`${baseUrl}/api/ext/${plugin}${subPath}`, { headers: headers() });
      expect(res.status, `GET ${plugin}${subPath}`).toBe(200);
      if (plugin === 'ext-webchat') {
        expect((await fetch(`${baseUrl}/api/ext/${plugin}${subPath}`)).status).toBe(401);
      }
    }
  });

  it('V2110-AUTH-04: PUT /api/admins 缺字段/非数组/元素非法一律 400 且不改写白名单', async () => {
    const { baseUrl, headers, dataDir } = await setup({ authDisabled: false });
    const adminsPath = path.join(dataDir, 'admins.json');
    const before = fs.readFileSync(adminsPath, 'utf8');

    for (const body of [
      {},
      { admins: 'not-an-array' },
      { admins: null },
      { admins: [null] },
      { admins: [{ platform: 'onebot' }] },
      { admins: [{ platform: 'onebot', uid: '' }] },
      { admins: [{ platform: 1, uid: '2' }] },
    ]) {
      const res = await fetch(`${baseUrl}/api/admins`, {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(fs.readFileSync(adminsPath, 'utf8')).toBe(before);
    }

    const ok = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ admins: [{ platform: 'onebot', uid: ' 20002 ' }] }),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(adminsPath, 'utf8'))).toEqual([{ platform: 'onebot', uid: '20002' }]);

    // 显式清空（合法数组）仍是允许的管理动作；缺字段才禁止。
    const clear = await fetch(`${baseUrl}/api/admins`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ admins: [] }),
    });
    expect(clear.status).toBe(200);
    expect(JSON.parse(fs.readFileSync(adminsPath, 'utf8'))).toEqual([]);
  });

  it('requires a session for TTS audio and accepts a 10 MiB WAV through the actual extension upload route', async () => {
    const { ctx, baseUrl, dataDir, headers } = await setup({ authDisabled: false });
    await ctx.plugin({ name: extTts.name, apply: extTts.apply, inject: extTts.inject }, {
      enabled: true,
      provider: 'gpt_sovits',
      __dataDir: dataDir,
    });
    const voicesUrl = `${baseUrl}/api/ext/ext-tts/voices`;
    expect((await fetch(voicesUrl)).status).toBe(401);

    const maxBytes = 10 * 1024 * 1024;
    const wav = Buffer.alloc(maxBytes);
    Buffer.from('524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000', 'hex').copy(wav);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt32LE(wav.length - 44, 40);
    const upload = (audio: Buffer, name: string) => fetch(voicesUrl, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        name,
        fileName: 'reference.wav',
        mimeType: 'audio/wav',
        audioBase64: audio.toString('base64'),
        promptText: '参考音频文字',
        promptLang: 'zh',
        textLang: 'zh',
      }),
    });
    const response = await upload(wav, '10 MiB voice');
    const result = await response.json() as { ok: boolean; voice: { id: string; localAudioFile: string } };
    expect(response.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ ok: true, voice: { id: expect.any(String), localAudioFile: expect.any(String) } });
    const sampleUrl = `${voicesUrl}/${result.voice.id}/sample`;
    expect((await fetch(sampleUrl)).status).toBe(401);
    const sample = await fetch(sampleUrl, { headers: headers() });
    expect(sample.status).toBe(200);
    expect(sample.headers.get('Content-Type')).toBe('audio/wav');
    expect(Buffer.from(await sample.arrayBuffer()).equals(wav)).toBe(true);

    const tooLarge = Buffer.concat([wav, Buffer.alloc(2)]);
    tooLarge.writeUInt32LE(tooLarge.length - 8, 4);
    tooLarge.writeUInt32LE(tooLarge.length - 44, 40);
    const oversized = await upload(tooLarge, 'Oversized voice');
    expect([400, 413]).toContain(oversized.status);
    expect(await oversized.json()).toMatchObject({ ok: false });
    expect(fs.readdirSync(path.join(dataDir, 'tts-voices')).sort()).toEqual(['index.json', result.voice.localAudioFile].sort());
  });
});
