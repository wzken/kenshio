import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const bot = fs.readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
const fullCompose = fs.readFileSync(new URL('../docker/compose/docker-compose.full.yml', import.meta.url), 'utf8');
const sidecarCompose = fs.readFileSync(new URL('../docker/compose/docker-compose.sidecar.yml', import.meta.url), 'utf8');
const sandbox = fullCompose.slice(fullCompose.indexOf('\n  sandbox:'), fullCompose.indexOf('\nnetworks:'));
const server = fs.readFileSync(new URL('../docker/sandbox/server.py', import.meta.url), 'utf8');
const sidecarDockerfile = fs.readFileSync(new URL('../docker/sandbox/Dockerfile', import.meta.url), 'utf8');
const builtinRequirements = fs.readFileSync(new URL('../docker/sandbox/requirements-builtin.txt', import.meta.url), 'utf8');
const sidecarRequirements = fs.readFileSync(new URL('../docker/sandbox/requirements.txt', import.meta.url), 'utf8');
const botDockerfile = fs.readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const runner = fs.readFileSync(new URL('../docker/sandbox/runner.py', import.meta.url), 'utf8');
const example = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');

describe('Docker sandbox isolation configuration', () => {
  it('defines a local build target for the Bot image', () => {
    expect(bot).toMatch(/build:\s+context: \.\s+target: \$\{KENSHIO_BOT_TARGET:-full\}/);
    expect(bot).toContain('image: kenshio/bot:${KENSHIO_BOT_TARGET:-full}');
    expect(bot).toContain('KENSHIO_WEBUI_HOST: ${KENSHIO_WEBUI_HOST:-0.0.0.0}');
    expect(bot).not.toContain('KENSHIO_BGE_M3_DIR');
  });

  it('defaults to the local runner without a sidecar URL or token', () => {
    expect(bot).not.toMatch(/^ {2}sandbox:/m);
    expect(bot).toContain('KENSHIO_LOCAL_SANDBOX: ${KENSHIO_LOCAL_SANDBOX:-1}');
    expect(bot).toContain('KENSHIO_SANDBOX_URL: ${KENSHIO_SANDBOX_URL:-}');
    expect(bot).toContain('KENSHIO_SANDBOX_TOKEN: ${KENSHIO_SANDBOX_TOKEN:-}');
    expect(sidecarCompose).toMatch(/extends:\s+file: docker\/compose\/docker-compose\.full\.yml\s+service: sandbox/);
    expect(sidecarCompose).toContain('context: ./docker/sandbox');
    expect(sandbox).toMatch(/SANDBOX_TOKEN:\s*\$\{KENSHIO_SANDBOX_TOKEN:\?/);
    expect(server.indexOf('SANDBOX_TOKEN must be a non-empty ASCII bearer token without whitespace'))
      .toBeLessThan(server.indexOf('    server = SandboxServer('));
    expect(server).toContain('SANDBOX_TOKEN must be a non-empty ASCII bearer token without whitespace');
    expect(example).not.toMatch(/^KENSHIO_SANDBOX_TOKEN=/m);
  });

  it('ships the local runner and its native requirements in an unprivileged Bot', () => {
    expect(botDockerfile).toContain('KENSHIO_LOCAL_SANDBOX=1');
    expect(botDockerfile).toContain('apt-get install -y --no-install-recommends python3 libseccomp2');
    expect(botDockerfile).toContain('COPY docker/sandbox/runner.py /opt/sandbox/runner.py');
    expect(botDockerfile).toContain('USER node');
    expect(bot).toContain('user: "1000:1000"');
    expect(bot).toContain('no-new-privileges:true');
    expect(bot).toContain('read_only: true');
    expect(bot).not.toMatch(/privileged:\s*true|cap_add:|seccomp[=:]/);
  });

  it('installs optional data and document libraries in the system Python import path', () => {
    expect(botDockerfile).toContain('ARG INSTALL_SANDBOX_PY=true');
    expect(botDockerfile).toContain('if [ "$INSTALL_SANDBOX_PY" = "true" ]; then');
    expect(botDockerfile).toContain('--target /usr/lib/python3/dist-packages');
    expect(botDockerfile).toContain('source=docker/sandbox/requirements-builtin.txt,target=/tmp/kenshio-requirements.txt');
    expect(botDockerfile).toContain('-r /tmp/kenshio-requirements.txt');
    expect(botDockerfile).toContain('fontconfig fonts-noto-cjk');
    expect(botDockerfile).toContain('fc-cache -f');
    expect(botDockerfile).toContain('/usr/share/kenshio/matplotlibrc');
    expect(bot).toContain('INSTALL_SANDBOX_PY: ${INSTALL_SANDBOX_PY:-true}');
  });

  it('installs pinned dependencies from binary wheels in both Docker sandboxes', () => {
    expect(botDockerfile).toContain('pip install --only-binary=:all:');
    expect(sidecarDockerfile).toContain('pip install --only-binary=:all: -r /opt/sandbox/requirements.txt');
    for (const requirements of [builtinRequirements, sidecarRequirements]) {
      const pins = requirements.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
      expect(pins).not.toHaveLength(0);
      for (const pin of pins) expect(pin).toMatch(/^[\w-]+==\d+(?:\.\d+)+$/);
      for (const name of ['matplotlib', 'pandas', 'openpyxl', 'pypdf', 'python-docx', 'ebooklib']) {
        expect(pins.some((pin) => pin.startsWith(`${name}==`))).toBe(true);
      }
    }
  });

  it('uses the same Linux named workspace volume in both services', () => {
    expect(bot).toContain('./data:/app/data');
    expect(bot).toContain('./plugins:/app/plugins');
    expect(bot).toContain('kenshio-core:/app/core');
    expect(bot).toContain('kenshio-workspaces:/app/data/workspaces');
    expect(sandbox).toContain('kenshio-workspaces:/workspaces:rw');
    expect(sandbox).not.toContain('./data/workspaces:');
    expect(botDockerfile).toContain('mkdir -p /app/data/workspaces');
  });

  it('starts a capability-limited coordinator and drops script identities', () => {
    expect(sidecarDockerfile).toContain('USER 0:0');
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
    expect(sidecarDockerfile).toContain('libseccomp2');
    expect(sidecarDockerfile).toContain('COPY runner.py /opt/sandbox/runner.py');
    expect(server).toContain('"python3", "/opt/sandbox/runner.py"');
    expect(runner).toContain('b"socket", b"socketpair", b"io_uring_setup", b"setsid", b"setpgid"');
    expect(runner).toContain('if library.seccomp_load(context) != 0:');
    expect(runner).toMatch(/    install_filter\(\)\s+os\.execvp\(/);
    for (const setting of ['read_only: true', 'ipc: none', 'mem_limit: 512m', 'cpus: "1.0"', 'pids_limit: 64']) {
      expect(sandbox).toContain(setting);
    }
    expect(sandbox).toMatch(/networks:\s+- sandbox_net\s+restart:/);
    expect(sandbox).not.toMatch(/^ {4}(?:ports|privileged):/m);
    expect(sidecarCompose).toMatch(/^  sandbox_net:\s+driver: bridge\s+internal: true/m);
  });

  it('supports optional mirror build args and BuildKit caches without altering upstream defaults', () => {
    expect(botDockerfile).toContain('ARG NPM_REGISTRY=https://registry.npmjs.org');
    expect(botDockerfile).toContain('ARG APT_MIRROR=""');
    expect(botDockerfile).toContain('ARG PIP_INDEX_URL=""');
    expect(botDockerfile).toContain('--mount=type=cache,target=/root/.npm');
    expect(botDockerfile).toContain('--mount=type=cache,target=/root/.cache/pip');
    expect(sidecarDockerfile).toContain('ARG APT_MIRROR=""');
    expect(sidecarDockerfile).toContain('ARG PIP_INDEX_URL=""');
    expect(sidecarDockerfile).toContain('--mount=type=cache,target=/root/.cache/pip');
    expect(bot).toContain('NPM_REGISTRY: ${NPM_REGISTRY:-https://registry.npmjs.org}');
    expect(bot).toContain('PIP_INDEX_URL: ${PIP_INDEX_URL:-}');
    expect(sandbox).toContain('PIP_INDEX_URL: ${PIP_INDEX_URL:-}');
  });

  it('ships dedicated Full, Standard, and Slim Docker compose presets with env templates and AI deploy guide', () => {
    const standardCompose = fs.readFileSync(new URL('../docker/compose/docker-compose.standard.yml', import.meta.url), 'utf8');
    const slimCompose = fs.readFileSync(new URL('../docker/compose/docker-compose.slim.yml', import.meta.url), 'utf8');
    const fullEnv = fs.readFileSync(new URL('../docker/env/.env.full.example', import.meta.url), 'utf8');
    const standardEnv = fs.readFileSync(new URL('../docker/env/.env.standard.example', import.meta.url), 'utf8');
    const slimEnv = fs.readFileSync(new URL('../docker/env/.env.slim.example', import.meta.url), 'utf8');
    const deployAiDoc = fs.readFileSync(new URL('../docs/deploy-ai.md', import.meta.url), 'utf8');

    const fullBot = fullCompose.slice(0, fullCompose.indexOf('\n  sandbox:'));
    const fullSandbox = fullCompose.slice(fullCompose.indexOf('\n  sandbox:'), fullCompose.indexOf('\nnetworks:'));

    // Full preset: dual-container bot + sandbox enabled by default (no sidecar profile gate)
    expect(fullBot).toMatch(/target:\s*full/);
    expect(fullBot).toContain('INSTALL_SANDBOX_PY: "true"');
    expect(fullBot).toContain('image: kenshio/bot:full');
    expect(fullBot).toContain('KENSHIO_BGE_M3_DIR: ${KENSHIO_BGE_M3_DIR:-/app/models/bge-m3-q8}');
    expect(fullBot).toContain('KENSHIO_SANDBOX_URL: ${KENSHIO_SANDBOX_URL:-http://sandbox:8080}');
    expect(fullBot).toMatch(/KENSHIO_SANDBOX_TOKEN:\s*\$\{KENSHIO_SANDBOX_TOKEN:\?/);
    expect(fullBot).toMatch(/depends_on:\s+sandbox:\s+condition:\s*service_healthy/);
    expect(bot).toContain('mem_limit: 2g');
    expect(fullBot).not.toContain('mem_limit:');
    expect(fullSandbox).not.toContain('profiles:');
    expect(fullSandbox).toMatch(/SANDBOX_TOKEN:\s*\$\{KENSHIO_SANDBOX_TOKEN:\?/);
    expect(fullCompose).toMatch(/^  sandbox_net:\s+driver: bridge\s+internal: true/m);

    // Standard preset: single-container full (bge-m3 + Python data/doc libs + built-in local sandbox, NO Docker sidecar)
    expect(standardCompose).toMatch(/target:\s*full/);
    expect(standardCompose).toContain('INSTALL_SANDBOX_PY: "true"');
    expect(standardCompose).toContain('image: kenshio/bot:full');
    expect(standardCompose).toContain('KENSHIO_BGE_M3_DIR: ${KENSHIO_BGE_M3_DIR:-/app/models/bge-m3-q8}');
    expect(standardCompose).not.toMatch(/KENSHIO_LOCAL_SANDBOX:|mem_limit:/);
    expect(standardCompose).not.toMatch(/^\s+sandbox:/m);
    expect(standardCompose).not.toContain('sandbox_net');

    // Slim preset: target slim + skip heavy Python libs + no forced baked bge-m3 dir + lower mem_limit
    expect(slimCompose).toMatch(/target:\s*slim/);
    expect(slimCompose).toContain('INSTALL_SANDBOX_PY: "false"');
    expect(slimCompose).toContain('image: kenshio/bot:slim');
    expect(slimCompose).toContain('KENSHIO_BGE_M3_DIR: ${KENSHIO_BGE_M3_DIR:-}');
    expect(slimCompose).toContain('mem_limit: 1g');
    expect(slimCompose).not.toContain('/app/models/bge-m3-q8');
    expect(slimCompose).not.toMatch(/^\s+sandbox:/m);

    // Shared settings must be inherited. CI also checks the fully rendered Compose model.
    expect(bot).toContain('"${KENSHIO_WEBUI_BIND_IP:-127.0.0.1}:${KENSHIO_HOST_PORT:-5340}:5340"');
    expect(bot).toContain('"${KENSHIO_ONEBOT_BIND_IP:-127.0.0.1}:${KENSHIO_ONEBOT_PORT:-6199}:6199"');
    for (const botSection of [fullBot, standardCompose, slimCompose]) {
      expect(botSection).toMatch(/extends:\s+file: docker-compose\.yml\s+service: bot/);
      expect(botSection).not.toMatch(/^    (?:user|read_only|security_opt|privileged|cap_add|volumes|ports):/m);
    }
    for (const [name, template] of [['full', fullEnv], ['standard', standardEnv], ['slim', slimEnv]]) {
      expect(template).toContain(`cp docker/env/.env.${name}.example .env`);
      expect(template).toContain(`docker compose --project-directory . -f docker/compose/docker-compose.${name}.yml`);
    }

    // Env templates & AI deploy runbook stay aligned
    expect(fullEnv).toContain('docker-compose.full.yml');
    expect(fullEnv).toContain('KENSHIO_SANDBOX_URL=http://sandbox:8080');
    expect(fullEnv).toContain('KENSHIO_MODEL_MIRROR');
    expect(standardEnv).toContain('docker-compose.standard.yml');
    expect(standardEnv).toContain('KENSHIO_MODEL_MIRROR');
    expect(standardEnv).not.toContain('KENSHIO_SANDBOX_TOKEN');
    expect(slimEnv).toContain('docker-compose.slim.yml');
    expect(deployAiDoc).toContain('docker-compose.full.yml');
    expect(deployAiDoc).toContain('docker-compose.standard.yml');
    expect(deployAiDoc).toContain('docker-compose.slim.yml');
    expect(deployAiDoc).toContain('--local-probe');
    expect(deployAiDoc).toContain('KENSHIO_WEBUI_TRUSTED_HOSTS');
    expect(deployAiDoc).toContain('DOCKER_CONFIG');
  });
});
