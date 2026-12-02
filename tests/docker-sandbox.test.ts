import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const compose = fs.readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const sandbox = compose.slice(compose.indexOf('\n  sandbox:'));
const server = fs.readFileSync(new URL('../docker/sandbox/server.py', import.meta.url), 'utf8');
const image = fs.readFileSync(new URL('../docker/sandbox/Dockerfile', import.meta.url), 'utf8');
const runner = fs.readFileSync(new URL('../docker/sandbox/runner.py', import.meta.url), 'utf8');

describe('Docker sandbox isolation configuration', () => {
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
});
