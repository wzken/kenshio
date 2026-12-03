import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSandbox } from '../../src/runtime/local-sandbox.ts';

const scopeHash = 'a'.repeat(16);
const request = { scopeHash, language: 'python' as const, code: 'print("hello")', timeoutSec: 2 };
const linux = process.platform === 'linux' && Boolean(process.getuid?.());
let directory: string;
let workspaces: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'kenshio-local-test-'));
  workspaces = join(directory, 'workspaces');
});

afterEach(() => rmSync(directory, { force: true, recursive: true }));

describe('local sandbox request handling', () => {
  it('rejects invalid parameters and pre-cancelled requests before touching the filesystem', async () => {
    const sandbox = createLocalSandbox(workspaces);
    const signal = new AbortController().signal;
    await expect(sandbox.execute({ ...request, scopeHash: '../other-workspace', signal })).rejects.toThrow('invalid');
    await expect(sandbox.execute({ ...request, code: 'x'.repeat(131_073), signal })).rejects.toThrow('invalid');
    await expect(sandbox.execute({ ...request, timeoutSec: 90, signal })).rejects.toThrow('invalid');
    await expect(sandbox.execute({ ...request, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(workspaces)).toBe(false);
  });

  it('fails closed when the runtime or workspace cannot support a runner', async () => {
    writeFileSync(workspaces, 'ordinary file');
    const sandbox = createLocalSandbox(workspaces);
    expect(await sandbox.available()).toBe(false);
    await expect(sandbox.execute({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable');
    expect(readFileSync(workspaces, 'utf8')).toBe('ordinary file');
  });
});

describe('local Linux sandbox integration', () => {
  async function ready() {
    const sandbox = createLocalSandbox(workspaces);
    if (!linux) {
      expect(await sandbox.available()).toBe(false);
      return undefined;
    }
    const available = await sandbox.available();
    if (!available && process.env.KENSHIO_REQUIRE_LOCAL_SANDBOX !== '1') {
      await expect(sandbox.execute({ ...request, signal: new AbortController().signal })).rejects.toThrow('unavailable');
      return undefined;
    }
    expect(available).toBe(true);
    return sandbox;
  }

  it('runs Python and Bash in one workspace with isolated filesystem, network and process access', async () => {
    const sandbox = await ready();
    if (!sandbox) return;
    const sibling = join(workspaces, 'b'.repeat(16));
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'secret'), 'private');
    const result = await sandbox.execute({ ...request, signal: new AbortController().signal, code: `
import errno, os, pathlib, socket, tempfile

def assert_denied(operation):
    try:
        operation()
    except OSError as error:
        assert error.errno in (errno.EPERM, errno.EACCES), error
    else:
        raise AssertionError('operation was allowed')

assert_denied(lambda: pathlib.Path('../${'b'.repeat(16)}/secret').read_bytes())
assert_denied(lambda: pathlib.Path('../${'b'.repeat(16)}/secret').write_bytes(b'changed'))
assert_denied(lambda: os.listdir('/proc'))
assert_denied(socket.socket)
assert_denied(lambda: os.kill(os.getppid(), 0))
assert_denied(lambda: os.symlink('/etc/passwd', 'link'))
assert 'KENSHIO_SANDBOX_TOKEN' not in os.environ
with tempfile.TemporaryFile() as scratch:
    scratch.write(b'workspace')
pathlib.Path('out.txt').write_text('allowed')
print('private business data intact')
` });
    expect(result).toMatchObject({ ok: true, exitCode: 0, changedFiles: [{ path: 'out.txt', size: 7 }] });
    expect(readFileSync(join(sibling, 'secret'), 'utf8')).toBe('private');
    const bash = await sandbox.execute({ ...request, signal: new AbortController().signal, language: 'bash', code: 'cat out.txt' });
    expect(bash).toMatchObject({ ok: true, stdout: 'allowed', changedFiles: [] });
  });

  it('rejects workspace symlinks', async () => {
    const sandbox = await ready();
    if (!sandbox) return;
    mkdirSync(join(workspaces, scopeHash));
    symlinkSync(directory, join(workspaces, scopeHash, 'link'));
    await expect(sandbox.execute({ ...request, signal: new AbortController().signal })).rejects.toThrow('link');
  });

  it('bounds output and terminates a process group on timeout or cancellation', async () => {
    const sandbox = await ready();
    if (!sandbox) return;
    const result = await sandbox.execute({ ...request, signal: new AbortController().signal, code:
      'import sys\nprint("x" * 100_000)\nprint("y" * 100_000, file=sys.stderr)' });
    expect(result).toMatchObject({ ok: true, stdout: 'x'.repeat(65_536), stderr: 'y'.repeat(65_536) });
    const timedOut = await sandbox.execute({ ...request, language: 'bash', timeoutSec: 1,
      code: '(sleep 2; echo escaped > escaped.txt) &\nwait', signal: new AbortController().signal });
    expect(timedOut).toMatchObject({ ok: false, timedOut: true, changedFiles: [] });
    const signal = AbortSignal.timeout(100);
    await expect(sandbox.execute({ ...request, language: 'bash', timeoutSec: 5,
      code: '(sleep 2; echo escaped > cancelled.txt) &\nwait', signal })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(existsSync(join(workspaces, scopeHash, 'escaped.txt'))).toBe(false);
    expect(existsSync(join(workspaces, scopeHash, 'cancelled.txt'))).toBe(false);
  }, 15_000);
});
