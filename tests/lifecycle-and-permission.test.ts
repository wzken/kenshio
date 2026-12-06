import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildChildArgs } from '../boot.mjs';
import { Context } from '../src/contracts.ts';
import { createKernel } from '../src/kernel.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('lifecycle plugin & Node --permission sandbox', () => {
  const tempDirs: string[] = [];

  function makeTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m0-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('writes reboot-ticket.json, runs bot/before-shutdown, and exits with requested code', async () => {
    const dir = makeTempRoot();
    const dataDir = path.join(dir, 'data');
    let shutdownRan = false;
    let exitedCode: number | null = null;

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir,
      safeMode: false,
      registerSignalHandlers: false,
      exitFn: ((code: number) => {
        exitedCode = code;
        throw new Error(`EXIT_${code}`);
      }) as (code: number) => never,
    });

    ctx.on('bot/before-shutdown', async () => {
      shutdownRan = true;
    });

    await expect(
      ctx.lifecycle.restartBot({
        exitCode: 42,
        reason: 'unit-test',
        replyTo: { platform: 'onebot', sessionId: 'group:12345' },
      }),
    ).rejects.toThrow('EXIT_42');

    expect(shutdownRan).toBe(true);
    expect(exitedCode).toBe(42);

    const ticket = JSON.parse(fs.readFileSync(path.join(dataDir, 'reboot-ticket.json'), 'utf8'));
    expect(ticket.exitCode).toBe(42);
    expect(ticket.reason).toBe('unit-test');
    expect(ticket.replyTo).toEqual({ platform: 'onebot', sessionId: 'group:12345' });
  });

  it('skips plugins/* when safeMode is active', async () => {
    const dir = makeTempRoot();
    const markerFile = path.join(dir, 'data', 'user-plugin-loaded.txt');
    fs.writeFileSync(
      path.join(dir, 'plugins', 'test-marker.ts'),
      `import fs from 'node:fs';\nexport const name = 'test-marker';\nexport function apply() { fs.writeFileSync(${JSON.stringify(markerFile)}, 'loaded'); }\n`,
      'utf8',
    );

    const safeCtx = await createKernel({
      rootDir: dir,
      safeMode: true,
      registerSignalHandlers: false,
      webuiListen: false,
    });
    expect(safeCtx.lifecycle.safeMode).toBe(true);
    expect(fs.existsSync(markerFile)).toBe(false);
    await safeCtx.root.fiber.dispose();

    const normalCtx = await createKernel({
      rootDir: dir,
      safeMode: false,
      registerSignalHandlers: false,
      webuiListen: false,
    });
    expect(normalCtx.lifecycle.safeMode).toBe(false);
    expect(fs.existsSync(markerFile)).toBe(true);
    await normalCtx.root.fiber.dispose();
  });

  it('enforces Node --permission boundaries (allow data/ write, block outside write & child_process)', () => {
    const dir = makeTempRoot();
    const allowedFile = path.join(dir, 'data', 'ok.txt');
    const forbiddenFile = path.join(dir, 'forbidden.txt');

    const probe = `
      import fs from 'node:fs';
      import { spawnSync } from 'node:child_process';
      fs.writeFileSync(${JSON.stringify(allowedFile)}, 'ok');
      let outsideBlocked = false;
      try { fs.writeFileSync(${JSON.stringify(forbiddenFile)}, 'no'); }
      catch (e) { outsideBlocked = e?.code === 'ERR_ACCESS_DENIED'; }
      let childBlocked = false;
      try { spawnSync(process.execPath, ['-v']); }
      catch (e) { childBlocked = e?.code === 'ERR_ACCESS_DENIED'; }
      if (!outsideBlocked || !childBlocked) {
        console.error({ outsideBlocked, childBlocked });
        process.exit(2);
      }
    `;

    const res = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${dir}`,
        `--allow-fs-write=${path.join(dir, 'data')}`,
        `--allow-fs-write=${path.join(dir, 'plugins')}`,
        '--allow-addons',
        '--allow-worker',
        '--input-type=module',
        '-e',
        probe,
      ],
      { encoding: 'utf8' },
    );

    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(allowedFile, 'utf8')).toBe('ok');
    expect(fs.existsSync(forbiddenFile)).toBe(false);
  });

  it('boots src/kernel.ts cleanly under boot.mjs --permission args without touching repo data/', () => {
    const sandboxRoot = makeTempRoot();
    const args = buildChildArgs(ROOT_DIR).filter((arg) => !arg.startsWith('--allow-fs-write='));
    const permissionAt = args.indexOf('--permission');
    args.splice(
      permissionAt + 1,
      0,
      `--allow-fs-read=${sandboxRoot}`,
      `--allow-fs-write=${path.join(sandboxRoot, 'data')}`,
      `--allow-fs-write=${path.join(sandboxRoot, 'plugins')}`,
    );

    const res = spawnSync(process.execPath, args, {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        KENSHIO_SAFE_MODE: '1',
        KENSHIO_ROOT_DIR: sandboxRoot,
        KENSHIO_WEBUI_PORT: '0',
        KENSHIO_SMOKE_EXIT: '1',
      },
      encoding: 'utf8',
    });

    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Kenshio started (safeMode=true)');
  });

  it('grants process creation for the opted-in Linux runner only', () => {
    expect(buildChildArgs(ROOT_DIR, {}, 'linux')).not.toContain('--allow-child-process');
    const env = { KENSHIO_LOCAL_SANDBOX: '1' };
    expect(buildChildArgs(ROOT_DIR, env, 'win32')).not.toContain('--allow-child-process');
    expect(buildChildArgs(ROOT_DIR, env, 'linux')).toEqual(expect.arrayContaining([
      '--permission', '--allow-child-process', '--allow-fs-read=/opt/sandbox/runner.py',
    ]));
  });

  it('shares shutdownPromise on concurrent exits and isolates failing shutdown hooks (P1-4)', async () => {
    const dir = makeTempRoot();
    const dataDir = path.join(dir, 'data');
    const timeline: string[] = [];
    let exitCallCount = 0;

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir,
      safeMode: false,
      registerSignalHandlers: false,
      exitFn: ((code: number) => {
        exitCallCount++;
        timeline.push(`exit:${code}`);
        throw new Error(`EXIT_${code}`);
      }) as (code: number) => never,
    });

    ctx.on('bot/before-shutdown', async () => {
      timeline.push('bad-hook');
      throw new Error('hook-boom');
    });
    ctx.on('bot/before-shutdown', async () => {
      timeline.push('slow-hook-start');
      await new Promise((r) => setTimeout(r, 40));
      timeline.push('slow-hook-end');
    });
    ctx.effect(() => () => {
      timeline.push('disposed');
    });

    const p1 = ctx.lifecycle.restartBot({ exitCode: 42, reason: 'first' });
    const p2 = ctx.lifecycle.restartBot({ exitCode: 43, reason: 'second' });
    const results = await Promise.allSettled([p1, p2]);

    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect(exitCallCount).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'reboot-ticket.json'), 'utf8')))
      .toMatchObject({ exitCode: 42, reason: 'first' });
    expect(timeline.indexOf('slow-hook-end')).toBeGreaterThan(-1);
    expect(timeline.indexOf('disposed')).toBeGreaterThan(timeline.indexOf('slow-hook-end'));
    expect(timeline.indexOf('exit:42')).toBeGreaterThan(timeline.indexOf('disposed'));
  });

  it('retries reboot-ticket until adapter is ready, deletes only on delivery, and cleans expired tickets (P1-4)', async () => {
    const dir = makeTempRoot();
    const dataDir = path.join(dir, 'data');
    const ticketPath = path.join(dataDir, 'reboot-ticket.json');

    // 1. Fresh ticket: pipeline ready before adapter -> retries and deletes ONLY after success
    fs.writeFileSync(
      ticketPath,
      JSON.stringify({
        at: new Date().toISOString(),
        exitCode: 42,
        reason: 'upgrade-test',
        replyTo: { platform: 'onebot', sessionId: 'group:888' },
      }),
      'utf8',
    );

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, {
      dataDir,
      registerSignalHandlers: false,
      ticketRetryIntervalMs: 20,
      ticketMaxRetries: 6,
    });
    await ctx.plugin(pipelinePlugin, {});
    const platform = createPlatformManager();
    ctx.provide('platform', platform);

    // Attempt 1 fails (no adapter yet) -> ticket must remain on disk
    await new Promise((r) => setTimeout(r, 10));
    expect(fs.existsSync(ticketPath)).toBe(true);

    // Register adapter before retry fires
    const sent: Array<{ sessionId: string; content: unknown }> = [];
    platform.registerAdapter({
      id: 'onebot',
      network: 'qq',
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
      async send(target, content) {
        sent.push({ sessionId: `${target.chatType}:${target.targetId}`, content });
      },
    });

    await new Promise((r) => setTimeout(r, 120));
    expect(sent).toHaveLength(1);
    expect(sent[0].sessionId).toBe('group:888');
    expect(String((sent[0].content as { text?: string }).text)).toContain('upgrade-test');
    expect(fs.existsSync(ticketPath)).toBe(false);
    await ctx.root.fiber.dispose();

    // 2. Expired ticket (>10 minutes) is immediately removed without sending
    const expiredAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    fs.writeFileSync(
      ticketPath,
      JSON.stringify({
        at: expiredAt,
        exitCode: 42,
        reason: 'stale',
        replyTo: { platform: 'onebot', sessionId: 'group:888' },
      }),
      'utf8',
    );

    const ctx2 = new Context();
    await ctx2.plugin(pipelinePlugin, {});
    const sent2: unknown[] = [];
    const platform2 = createPlatformManager();
    platform2.registerAdapter({
      id: 'onebot',
      network: 'qq',
      capabilities: { streaming: false, quote: true, forward: true, segmentedReply: true, richSegments: true, actions: [] },
      async send(_target, content) {
        sent2.push(content);
      },
    });
    ctx2.provide('platform', platform2);
    await ctx2.plugin(lifecyclePlugin, {
      dataDir,
      registerSignalHandlers: false,
      ticketRetryIntervalMs: 15,
      ticketMaxRetries: 3,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sent2).toHaveLength(0);
    expect(fs.existsSync(ticketPath)).toBe(false);
    await ctx2.root.fiber.dispose();

    // 3. Exhausted retries do NOT delete undelivered ticket, and dispose cancels pending retries
    fs.writeFileSync(
      ticketPath,
      JSON.stringify({
        at: new Date().toISOString(),
        exitCode: 42,
        reason: 'offline-adapter',
        replyTo: { platform: 'onebot', sessionId: 'group:888' },
      }),
      'utf8',
    );
    const ctx3 = new Context();
    await ctx3.plugin(lifecyclePlugin, {
      dataDir,
      registerSignalHandlers: false,
      ticketRetryIntervalMs: 15,
      ticketMaxRetries: 2,
    });
    await ctx3.plugin(pipelinePlugin, {});
    ctx3.provide('platform', createPlatformManager());
    await new Promise((r) => setTimeout(r, 60));
    expect(fs.existsSync(ticketPath)).toBe(true);
    await ctx3.root.fiber.dispose();
  });
});
