import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { copyState, copyVerified, owned, requireHost, runtimeEntries, syncPath, tree } from './activation-tree.mjs';
import { activeRoot, exists, trusted, writeRecord } from './host-io.mjs';

const ok = status => ({ ok: true, status });
const read = file => JSON.parse(trusted(file, 2097152).toString('utf8'));
const save = (file, value) => writeRecord(path.dirname(file), path.basename(file), value);
const active = host => activeRoot(host.dir);
const revision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const releaseName = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name);
const cleanEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const core = ['storage-sqlite', 'conversation-core', 'turn-runtime'];
const manual = () => Object.assign(new Error('update: service or write state uncertain; manual intervention required, do not retry'), { code: 'UPDATE_MANUAL' });
const oldCode = dir => tree(dir, { code: true, omit: ['data', 'plugins', 'update-control'] });

// Recovery may itself have published a status or revoked a drain lease. Only
// ignore that small operator-owned channel, never a bot-writable subtree.
function releaseTree(root) {
  const control = path.join(root, 'update-control');
  if (exists(control)) {
    owned(control);
    for (const name of fs.readdirSync(control)) {
      requireHost(['drain.json', 'status.json'].includes(name), 'unexpected control entry');
      owned(path.join(control, name), false);
    }
  }
  return tree(root, { omit: ['update-control'] });
}

function discardPrivate(dir, parent) {
  try {
    requireHost(path.dirname(dir) === parent && fs.realpathSync(dir) === dir, 'unsafe temporary path');
    fs.rmSync(dir, { recursive: true });
  } catch {
    // Don't turn a committed activation or uncertain response into a retry.
    process.emitWarning('update: private work directory retained; operator cleanup required');
  }
}

function point(host, from, to) {
  requireHost(active(host) === from, 'current changed');
  owned(to);
  const tmp = path.join(host.dir, `.link-${randomUUID()}`);
  fs.symlinkSync(to, tmp);
  fs.renameSync(tmp, path.join(host.dir, 'current'));
  syncPath(host.dir);
  requireHost(active(host) === to, 'switch failed');
}

async function locked(dir, task) {
  requireHost(process.platform === 'linux' && path.isAbsolute(dir) && dir !== '/', 'Linux host directory required');
  const owner = owned(dir);
  for (let p = path.dirname(dir); p !== '/'; p = path.dirname(p)) {
    const s = fs.lstatSync(p);
    requireHost([0, owner.uid].includes(s.uid) && (!(s.mode & 0o022) || (s.mode & 0o1000)), 'untrusted host ancestor');
  }
  const fd = fs.openSync(dir, 'r');
  try {
    // flock(2) belongs to the open file description, not the short-lived helper.
    const lock = spawnSync('/usr/bin/flock', ['-n', '3'], { env: cleanEnv, stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (lock.status === 1) return ok('busy');
    requireHost(lock.status === 0, 'host lock unavailable');
    const releases = path.join(dir, 'releases');
    const state = path.join(dir, 'state');
    const adapter = path.join(dir, 'adapter');
    requireHost((owned(state).mode & 0o777) === 0o700 && owned(state).dev === owned(releases).dev, 'private same-device state required');
    requireHost(owned(adapter, false).mode & 0o100, 'adapter not executable');
    const { botUid, requiredPlugins, timeoutMs = 120000 } = read(path.join(dir, 'host.json'));
    requireHost(Number.isSafeInteger(botUid) && botUid > 0 && botUid !== owner.uid
      && Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 900000
      && Array.isArray(requiredPlugins) && requiredPlugins.length > 0
      && requiredPlugins.every(p => typeof p === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(p)), 'invalid host policy');
    return await task({ dir, releases, state, adapter, fd, botUid, requiredPlugins, timeoutMs, journal: path.join(state, 'activation.json') });
  } finally { fs.closeSync(fd); }
}

// No shell, inherited secrets, paths from a request, or candidate-defined hooks.
function call(host, action, fields) {
  owned(host.adapter, false);
  const { botUid, requiredPlugins, timeoutMs } = host;
  const result = spawnSync(host.adapter, [action], {
    cwd: host.dir, env: cleanEnv, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 65536,
    stdio: ['pipe', 'pipe', 'ignore', host.fd], encoding: 'utf8',
    input: JSON.stringify({ ...fields, botUid, requiredPlugins, timeoutMs }),
  });
  let report;
  if (!result.error && result.status === 0) {
    try { report = JSON.parse(result.stdout); } catch { /* never log adapter output */ }
  }
  requireHost(report?.ok === true, `${action} failed`);
  return report;
}

function identity(build) {
  requireHost(build?.distribution === 'archive' && revision(build.revision)
    && typeof build.version === 'string' && build.version && Number.isSafeInteger(build.ledgerSchema), 'untrusted build identity');
  const { revision: sha, version, ledgerSchema } = build;
  return { revision: sha, version, ledgerSchema };
}

function validPlugins(ids) {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id));
}

function healthy(report, expected, requiredPlugins) {
  requireHost(isDeepStrictEqual(identityFields(report), expected) && report.safeMode === false && report.workspace === true
    && validPlugins(report.plugins) && requiredPlugins.every(id => report.plugins.includes(id)), 'health mismatch');
}

function identityFields({ revision, version, ledgerSchema }) { return { revision, version, ledgerSchema }; }

function probe(host, action, releaseDir, source, expected, work) {
  const shadowDir = path.join(work, action);
  fs.mkdirSync(shadowDir, { mode: 0o700 });
  copyState(source, shadowDir, true);
  const report = call(host, action, { releaseDir, shadowDir });
  requireHost(report.offline === true && report.isolated === true && report.noTasks === true && report.uid === host.botUid,
    'isolation not confirmed');
  healthy(report, expected, core);
  discardPrivate(shadowDir, work);
}

function fence(host) {
  const proof = call(host, 'fence', {});
  requireHost(proof.stopped === true && proof.closed === true && proof.noWrites === true && proof.noEffects === true,
    'cannot prove closed and stopped');
}

function finish(host, transaction, result) {
  save(path.join(host.state, `activation-${transaction.id}.json`), { ...transaction, result });
  fs.unlinkSync(host.journal);
  syncPath(host.state);
}

function start(host, tx, releaseDir, expected, phase, previousPlugins) {
  requireHost(active(host) === releaseDir, 'unexpected release');
  // Once systemd may start a production process even a lost reply is irreversible.
  tx.phase = phase;
  save(host.journal, tx);
  const report = call(host, 'start', { releaseDir });
  healthy(report, expected, [...core, ...host.requiredPlugins]);
  requireHost(report.live === true && active(host) === releaseDir, 'running release not confirmed');
  // The service is already live. A non-critical difference is an operator
  // warning, not an activation failure or a reason to restore old data.
  let reason;
  if (phase === 'opening') {
    if (!validPlugins(previousPlugins) || !previousPlugins.length) {
      reason = '必要插件已运行，未取得切换前的插件清单，无法核对其他插件，请在宿主检查。';
    } else {
      const before = new Set(previousPlugins), after = new Set(report.plugins);
      const missing = [...before].filter(id => !after.has(id)).sort();
      const added = [...after].filter(id => !before.has(id)).sort();
      tx.plugins = { missing, added };
      if (missing.length) reason = `服务已开启，部分功能已降级：${missing.length} 个原运行插件未运行，新增 ${added.length} 个。请在宿主核对，勿倒库。`;
      else if (added.length) reason = `原运行插件均在运行，新增 ${added.length} 个，请在宿主核对。`;
    }
  }
  finish(host, tx, phase === 'opening' ? 'activated' : 'recovered');
  return reason;
}

function rollback(host, tx) {
  requireHost(['stopping', 'switching'].includes(tx.phase) && releaseName(tx.old) && revision(tx.target?.revision)
    && typeof tx.id === 'string' && /^[0-9a-f-]{36}$/.test(tx.id), 'invalid recovery state');
  const old = path.join(host.releases, tx.old);
  const next = path.join(host.releases, tx.id);
  const snapshot = path.join(host.state, `snapshot-${tx.id}`);
  const linked = active(host);
  requireHost(linked === old || (tx.phase === 'switching' && linked === next), 'unexpected release');
  fence(host);
  requireHost(isDeepStrictEqual(identity(read(path.join(old, 'build-info.json'))), tx.current)
    && oldCode(old) === tx.oldCode, 'old release changed');
  if (tx.phase === 'switching' || tx.snapshot !== undefined) {
    requireHost(tree(snapshot) === tx.snapshot && releaseTree(old) === tx.oldTree,
      'snapshot or old release changed');
  }
  if (tx.phase === 'switching') {
    requireHost(releaseTree(next) === tx.newTree, 'new state changed');
    if (linked === next) point(host, next, old);
  }
  save(path.join(host.state, `failed-${tx.target.revision}.json`), { id: tx.id, phase: tx.phase });
  start(host, tx, old, tx.current, 'resuming');
}

export async function recoverUpdate({ hostDir }) {
  return locked(hostDir, host => {
    if (!exists(host.journal)) return ok('idle');
    try { rollback(host, read(host.journal)); } catch { throw manual(); }
    return ok('recovered');
  });
}

export async function activateUpdate({ hostDir, stagedDir, current, target, preflight, idle, rehearseOnly = false }) {
  return locked(hostDir, async host => {
    if (exists(host.journal)) throw manual();
    const old = active(host);
    const tx = { id: randomUUID(), old: path.basename(old), current: identity(current), target: identity(target), phase: 'stopping' };
    requireHost(tx.current.ledgerSchema === tx.target.ledgerSchema && tx.current.revision !== tx.target.revision
      && !exists(path.join(host.state, `failed-${tx.target.revision}.json`)), 'incompatible, unchanged or quarantined revision');
    requireHost(stagedDir.startsWith(`${host.state}/`) && typeof rehearseOnly === 'boolean', 'invalid staging path');
    owned(stagedDir);
    const next = path.join(host.releases, tx.id);
    const snapshot = path.join(host.state, `snapshot-${tx.id}`);
    const work = path.join(host.state, `work-${tx.id}`);
    const prepared = path.join(work, 'prepared');
    const check = async (phase, runningPlugins) => {
      const report = await preflight({ currentDir: old, stagedDir, stateDir: host.state, phase, runningPlugins });
      requireHost(report?.ok === true && active(host) === old
        && isDeepStrictEqual(read(path.join(old, 'build-info.json')), current)
        && isDeepStrictEqual(read(path.join(stagedDir, 'build-info.json')), target), 'preflight or identity mismatch');
    };
    await check('initial');
    for (const key of [...runtimeEntries, 'node_modules', 'update-control']) {
      requireHost(!exists(path.join(stagedDir, key)), 'state in candidate');
    }
    tx.oldCode = oldCode(old);
    fs.mkdirSync(work, { mode: 0o700 });
    try {
      const code = copyVerified(stagedDir, prepared, { code: true, normalize: true });
      call(host, 'prepare', { releaseDir: prepared });
      requireHost(owned(path.join(prepared, 'node_modules')).isDirectory()
        && tree(prepared, { code: true, omit: ['node_modules'] }) === code, 'prepared code changed');
      const withDeps = tree(prepared, { code: true });
      probe(host, 'rehearse', prepared, old, tx.target, work);
      requireHost(tree(prepared, { code: true }) === withDeps && tree(stagedDir, { code: true, normalize: true }) === code,
        'rehearsal changed code');
      if (rehearseOnly) return ok('rehearsed');
      if (await idle() !== true) return ok('busy');
      requireHost(active(host) === old, 'current changed');
      save(host.journal, tx);
      try {
        const stopped = call(host, 'stop', { releaseDir: old });
        if (stopped.busy === true && stopped.untouched === true && stopped.stopped === undefined) {
          finish(host, tx, 'busy');
          return ok('busy');
        }
        requireHost(stopped.stopped === true, 'stop not confirmed');
        fence(host);
        tx.snapshot = copyVerified(old, snapshot);
        tx.oldTree = releaseTree(snapshot);
        save(host.journal, tx);
        await check('stopped', stopped.plugins);
        requireHost(oldCode(old) === tx.oldCode && tree(stagedDir, { code: true, normalize: true }) === code
          && tree(prepared, { code: true }) === withDeps,
          'candidate changed');
        copyState(snapshot, prepared);
        tx.newTree = releaseTree(prepared);
        fs.renameSync(prepared, next);
        syncPath(host.releases);
        syncPath(work);
        tx.phase = 'switching';
        save(host.journal, tx);
        requireHost(tree(snapshot) === tx.snapshot && tree(old) === tx.snapshot, 'source or backup changed');
        point(host, old, next);
        probe(host, 'canary', next, next, tx.target, work);
        fence(host);
        requireHost(tree(next) === tx.newTree && tree(old) === tx.snapshot && tree(snapshot) === tx.snapshot, 'write during canary');
        const reason = start(host, tx, next, tx.target, 'opening', stopped.plugins);
        return { ...ok('activated'), ...(reason ? { reason } : {}) };
      } catch {
        try { rollback(host, tx); } catch { throw manual(); }
        throw Object.assign(new Error('update: activation failed; previous release recovered, target quarantined'), { code: 'UPDATE_ROLLED_BACK' });
      }
    } finally {
      discardPrivate(work, host.state);
    }
  });
}
