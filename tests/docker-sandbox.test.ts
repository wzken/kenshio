import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const compose = fs.readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const sandbox = compose.slice(compose.indexOf('\n  sandbox:'));
const server = fs.readFileSync(new URL('../docker/sandbox/server.py', import.meta.url), 'utf8');
const image = fs.readFileSync(new URL('../docker/sandbox/Dockerfile', import.meta.url), 'utf8');
const runner = fs.readFileSync(new URL('../docker/sandbox/runner.py', import.meta.url), 'utf8');

describe('Docker sandbox isolation configuration', () => {
  it('defines a local build target for the Bot image', () => {
    const bot = compose.slice(0, compose.indexOf('\n  sandbox:'));
    expect(bot).toMatch(/build:\s+context: \.\s+target: \$\{KENSHIO_BOT_TARGET:-full\}/);
    expect(bot).toContain('image: kenshio/bot:${KENSHIO_BOT_TARGET:-full}');
    expect(bot).toContain('KENSHIO_WEBUI_HOST: ${KENSHIO_WEBUI_HOST:-0.0.0.0}');
    expect(bot).toContain('KENSHIO_BGE_M3_DIR: ${KENSHIO_BGE_M3_DIR:-/app/models/bge-m3-q8}');
  });

  it('requires an explicitly configured shared token in both Compose services', () => {
    const assignment = '${KENSHIO_SANDBOX_TOKEN:?Set the shared sandbox token}';
    for (const config of [compose, fs.readFileSync(new URL('../docker/sandbox/compose-snippet.yml', import.meta.url), 'utf8')]) {
      expect(config.match(/^\s+(?:KENSHIO_)?SANDBOX_TOKEN:.+$/gm)?.map((line) => line.trim().split(': ')[1]))
        .toEqual([assignment, assignment]);
    }
  });

  it('uses the same Linux named workspace volume in both services', () => {
    expect(compose).toContain('kenshio-workspaces:/app/data/workspaces');
    expect(sandbox).toContain('kenshio-workspaces:/workspaces:rw');
    expect(sandbox).not.toContain('./data/workspaces:');
    const snippet = fs.readFileSync(new URL('../docker/sandbox/compose-snippet.yml', import.meta.url), 'utf8');
    expect(snippet).toContain('kenshio-workspaces:/app/data/workspaces');
    expect(snippet).toContain('kenshio-workspaces:/workspaces:rw');
    expect(snippet).toContain('user: "0:0"');
    expect(snippet).not.toContain('./data/workspaces:');
    expect(fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8'))
      .toContain('mkdir -p /app/data/workspaces');
  });

  it('starts a capability-limited coordinator and drops script identities', () => {
    expect(image).toContain('USER 0:0');
    expect(sandbox).toContain('user: "0:0"');
    expect(sandbox).toMatch(/cap_drop:\s+- ALL/);
    expect(sandbox).toMatch(/cap_add:\s+- SETUID\s+- SETGID\s+- DAC_OVERRIDE\s+- FOWNER\s+- KILL\s+security_opt:/);
    expect(sandbox).toContain('no-new-privileges:true');
    for (const option of ['--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs']) {
      expect(server).toContain(option);
    }
    expect(server).toContain('missing required capabilities');
    expect(server).toContain('u:{BOT_UID}:rwX');
  });

  it('keeps identity state outside runner workspaces and probes the filesystem', () => {
    expect(server).not.toMatch(/os\.(?:get|set)xattr/);
    expect(server).toContain('UID_STATE_ROOT = WORKSPACES_ROOT / ".sandbox-state"');
    expect(server).toContain('os.chmod(UID_STATE_ROOT, 0o700)');
    expect(server).toContain('workspace volume must support POSIX ACLs');
    const identityProbe = server.indexOf('    probe_runner(probe_uid)');
    expect(identityProbe).toBeGreaterThan(-1);
    expect(identityProbe).toBeLessThan(server.indexOf('    server = SandboxServer('));
  });

  it('installs a fail-closed inherited network filter with fixed resource limits', () => {
    expect(image).toContain('libseccomp2');
    expect(image).toContain('COPY runner.py /opt/sandbox/runner.py');
    expect(server).toContain('"python3", "/opt/sandbox/runner.py"');
    expect(runner).toContain('b"socket", b"socketpair", b"io_uring_setup", b"setsid", b"setpgid"');
    expect(runner).toContain('if library.seccomp_load(context) != 0:');
    expect(runner.indexOf('    install_filter()')).toBeLessThan(runner.indexOf('    os.execvp('));
    for (const setting of ['read_only: true', 'ipc: none', 'mem_limit: 512m', 'pids_limit: 64', 'internal: true']) {
      expect(sandbox).toContain(setting);
    }
  });

  it('supports optional mirror build args and BuildKit caches without altering upstream defaults', () => {
    const botDockerfile = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    expect(botDockerfile).toContain('ARG NPM_REGISTRY=https://registry.npmjs.org');
    expect(botDockerfile).toContain('ARG APT_MIRROR=""');
    expect(botDockerfile).toContain('--mount=type=cache,target=/root/.npm');
    expect(image).toContain('ARG APT_MIRROR=""');
    expect(image).toContain('ARG PIP_INDEX_URL=""');
    expect(image).toContain('--mount=type=cache,target=/root/.cache/pip');
    expect(compose).toContain('NPM_REGISTRY: ${NPM_REGISTRY:-https://registry.npmjs.org}');
    expect(compose).toContain('PIP_INDEX_URL: ${PIP_INDEX_URL:-}');
    expect(fs.existsSync(new URL('../.env.example', import.meta.url))).toBe(true);
  });
});
