// Host policy and the signed release are authoritative. A mailbox entry is
// merely a hint, never proof of an administrator, a key, or an install source.
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { inMaintenanceWindow, stablePatch, validWindow, versionChannel } from '../../src/shared/update.ts';
import { discoveryId } from '../../src/runtime/update-service.ts';
import { activateUpdate, recoverUpdate } from './activate.mjs';
import { owned, requireHost } from './activation-tree.mjs';
import { activeRoot, controlDir, exists, mailbox, trusted, withControllerLock, writeRecord } from './host-io.mjs';
import { discover, stage, verifyManifest } from './source.mjs';
import { preflight } from './preflight.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const uuid = s => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const manual = '切换结果未确认，请在宿主检查事务记录。禁止自动重试或直接恢复旧库。';
const rolledBack = '开放服务前验证失败，旧版已恢复，候选已隔离。';
const receiptName = 'controller.json';

function policyOf({ update }) {
  requireHost(update && ['stable', 'beta'].includes(update.channel) && typeof update.publicKey === 'string'
    && (update.approvedDigest === undefined || digest(update.approvedDigest)), 'invalid update policy');
  const window = update.auto === undefined ? undefined : `${update.auto?.start}-${update.auto?.end} UTC`;
  requireHost(!window || (validWindow(window) && update.channel === 'stable'), 'invalid UTC window');
  const allowRequests = update.allowRequests === true;
  const allowApply = allowRequests && update.allowApply === true;
  return { channel: update.channel, window, allowRequests, allowApply, autoAllowed: allowApply && !!window };
}

// An optional window applies to ALL mailbox installs, not just requests
// claiming to be automatic. Crossing a release line needs an exact host pin.
export function permitted(policy, update, current, candidate, automatic, now) {
  if (candidate.pluginReview || !policy.allowApply || (policy.window && !inMaintenanceWindow(policy.window, now))) return false;
  const patch = policy.channel === 'stable' && stablePatch(current.version, candidate.version);
  if (automatic && !(policy.autoAllowed && patch)) return false;
  return update.approvedDigest !== undefined ? update.approvedDigest === candidate.digest : patch;
}

export function validRequest(req, current, channel, now, waiting = false) {
  return !!req && typeof req === 'object' && Object.keys(req).length === 9 && uuid(req.nonce)
    && Number.isSafeInteger(req.at) && req.at <= now && now - req.at < (waiting ? 86400000 : 300000)
    && ['prepare', 'apply'].includes(req.action) && typeof req.automatic === 'boolean' && req.channel === channel
    && req.revision === current.revision && sha(req.targetRevision) && digest(req.targetId)
    && typeof req.version === 'string' && ['beta', 'stable'].includes(versionChannel(req.version));
}

function heartbeat(root, config, current) {
  const hb = mailbox(root, config.botUid, 'runtime.json');
  if (hb?.version === current.version && hb.revision === current.revision && hb.safeMode === false
    && Number.isSafeInteger(hb.pid) && hb.pid > 1 && Number.isSafeInteger(hb.at) && hb.at <= Date.now() && Date.now() - hb.at < 10000
    && Array.isArray(hb.plugins) && hb.plugins.every(id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id))) return hb;
}

function alive(root, config, current, draining, since = 0) {
  const hb = heartbeat(root, config, current);
  return hb?.idle === true && hb.draining === draining && hb.at >= since && config.requiredPlugins.every(id => hb.plugins.includes(id)) ? hb : undefined;
}

function reviewReason(count) {
  return `${count} 个已启用或仍运行的用户或未识别插件不在离线演练范围，后台写入未核实。请在宿主核对后手动安装。`;
}

function verifiedCandidate(state, record, publicKey) {
  requireHost((uuid(record.slot) || digest(record.slot)) && digest(record.digest), 'missing signed candidate');
  const dir = path.join(state, `candidate-${record.slot}`);
  owned(dir);
  const raw = trusted(path.join(dir, 'kenshio-update.json'), 2 * 1024 * 1024);
  const signature = trusted(path.join(dir, 'kenshio-update.json.sig'), 256).toString();
  const { build } = verifyManifest(raw, signature, publicKey);
  requireHost(hash(raw) === record.digest && build.version === record.version && build.revision === record.targetRevision,
    'candidate identity changed');
  return { build, stagedDir: path.join(dir, 'kenshio') };
}

function readInstalled(root) {
  const current = JSON.parse(trusted(path.join(root, 'build-info.json'), 2097152));
  requireHost(current?.distribution === 'archive' && current.formatVersion === 1 && sha(current.revision)
    && !/^0+$/.test(current.revision) && typeof current.version === 'string' && versionChannel(current.version) === current.channel
    && ['stable', 'beta'].includes(current.channel), 'managed release required');
  return current;
}

function publish(host, root, policy, record) {
  const { phase, reason, revision, targetRevision, acknowledged, digest: id } = record;
  const { update } = host.config;
  const status = { ...policy, revision, at: Date.now(), phase, reason, acknowledged, targetRevision, digest: id };
  if (record.manual) Object.assign(status, { manual: true, allowRequests: false, allowApply: false, autoAllowed: false });
  if (phase === 'ready') {
    status.allowApply = policy.allowApply && (update.approvedDigest !== undefined ? update.approvedDigest === id
      : policy.channel === 'stable' && stablePatch(readInstalled(root).version, record.version));
    if (!status.allowApply) status.reason = '演练已通过，需部署主机授权此版本。';
  }
  if (record.pluginReview) {
    status.allowApply = status.autoAllowed = false;
    if (phase === 'ready') status.reason = reviewReason(record.pluginReview.count);
  }
  writeRecord(host.state, receiptName, record);
  writeRecord(controlDir(root), 'status.json', status, 0o644);
  return status;
}

async function execute(host, command, confirm, fetchImpl) {
  const { hostDir, config, state } = host;
  const journal = path.join(state, 'activation.json');
  const receipt = path.join(state, receiptName);
  const prior = exists(receipt) ? JSON.parse(trusted(receipt)) : {};
  const recovery = command === 'recover' ? await recoverUpdate({ hostDir }) : undefined;
  if (recovery?.status === 'busy') return { phase: 'busy' };
  const root = activeRoot(hostDir);
  const current = readInstalled(root);
  const policy = policyOf(config);
  const { channel } = policy;
  if (command === 'check') return discover({ channel, current, fetchImpl });
  const revision = current.revision;
  const fingerprint = hash(JSON.stringify(config));
  const base = { revision, fingerprint, channel };
  const persist = record => publish(host, root, policy, record);
  const same = prior.revision === revision && prior.fingerprint === fingerprint;
  const interrupted = ['applying', 'preparing'].includes(prior.phase);
  if (recovery?.status === 'recovered') {
    writeRecord(controlDir(root), 'drain.json', { revision, until: 0 }, 0o644);
    return persist({ ...base, phase: 'rolled-back', reason: rolledBack, seenAt: Date.now(),
      targetRevision: prior.targetRevision, acknowledged: prior.acknowledged });
  }
  if (exists(journal) || prior.manual || (interrupted && prior.phase === 'applying')) {
    return persist({ ...base, phase: 'blocked', manual: true, targetRevision: prior.targetRevision,
      acknowledged: prior.acknowledged, reason: manual });
  }
  if (command === 'recover') return { phase: 'idle' };
  const previous = same ? prior : { ...base, seenAt: prior.seenAt, phase: 'idle' };
  const bot = command === 'tick';
  if (bot && prior.fingerprint && !same) {
    return persist({ ...base, seenAt: Date.now(), phase: 'idle', reason: '运行版本或授权有变化，请重新检查。' });
  }
  const request = () => mailbox(root, config.botUid, 'request.json');
  const req = bot && policy.allowRequests ? request() : undefined;
  const waiting = previous.phase === 'waiting';
  const resume = waiting && !!req && req.nonce === previous.acknowledged && previous.requestHash === hash(JSON.stringify(req));
  if (bot && interrupted) return persist({ ...previous, phase: 'failed', reason: '上次演练中断，请在宿主重新检查。' });
  if (bot && waiting && !resume) return persist({ ...previous, phase: 'failed', reason: '等待期间请求已改变或失效，请重新核对。' });
  if (bot && (!validRequest(req, current, channel, Date.now(), resume) || ((req.at <= (prior.seenAt ?? 0) || req.nonce === prior.acknowledged) && !resume))) {
    return persist(waiting ? { ...previous, phase: 'failed', reason: '等待已过期，请在宿主重新确认。' } : previous);
  }
  const apply = bot ? req.action === 'apply' : command === 'apply';
  // The mailbox cannot certify a human, even with automatic:false and a
  // pinned release. Keep the review available to the independent operator.
  if (bot && apply && previous.phase === 'ready' && previous.pluginReview) {
    return persist({ ...previous, acknowledged: req.nonce, seenAt: req.at });
  }
  // Never permit a writable mailbox to fill state/ with repeated downloads of
  // one release. A failed attempt needs a new release or an operator preview.
  if (bot && !apply && prior.revision === revision && prior.targetRevision === req.targetRevision
    && ['blocked', 'failed', 'rolled-back', 'ready'].includes(prior.phase)) {
    if (same) return persist({ ...prior, acknowledged: req.nonce, seenAt: req.at });
    return persist({ ...previous, phase: 'blocked', targetRevision: req.targetRevision, acknowledged: req.nonce,
      seenAt: req.at, reason: '宿主策略已变更，请在宿主重新演练。' });
  }
  const choice = bot ? req.targetId : confirm;
  const accepted = { ...base, seenAt: req?.at ?? Date.now(), acknowledged: req?.nonce,
    requestHash: req ? hash(JSON.stringify(req)) : undefined };
  let record = { ...accepted, targetRevision: req?.targetRevision, phase: 'preparing' };
  let reason = '无法核实官方发布或提交，未执行更新。';
  let lease;
  let uncertain = false;
  try {
    if (apply) {
      reason = '目标摘要、演练或宿主授权已失效，请重新准备。';
      requireHost((previous.phase === 'ready' || resume) && digest(choice) && choice === previous.digest
        && (!req || req.version === previous.version && req.targetRevision === previous.targetRevision), 'invalid confirmation');
      record = { ...previous, ...accepted, phase: 'waiting' };
      if (bot) {
        requireHost(policy.allowApply && (!req.automatic || policy.autoAllowed), 'not authorized');
        if (policy.window && !inMaintenanceWindow(policy.window, Date.now())) {
          requireHost(!req.automatic, 'window closed');
          return persist({ ...record, reason: '等待宿主维护时段。' });
        }
        requireHost(permitted(policy, config.update, current, record, req.automatic, Date.now()), 'out of scope');
      }
      if (!alive(root, config, current, false)) return persist({ ...record, phase: bot ? 'waiting' : 'ready',
        reason: '尚未确认服务空闲，未停机。' });
    }
    persist(record);
    const result = await discover({ channel, current, fetchImpl });
    const target = result.target;
    if (result.state === 'current' && !bot && !apply) return persist({ ...base, phase: 'idle', reason: '没有较新发行版。' });
    requireHost(result.state === 'available' && target && (!req || target.revision === req.targetRevision && target.version === req.version), 'target changed');
    if (!apply) {
      requireHost(!req || choice === discoveryId(target), 'stale discovery');
      requireHost(!req?.automatic || policy.autoAllowed && inMaintenanceWindow(policy.window, Date.now())
        && stablePatch(current.version, target.version), 'automatic preparation outside policy');
      // Deterministic for mailbox requests, so even alternating invalid requests
      // cannot allocate duplicate staging directories for the same release.
      const slot = bot ? discoveryId(target) : randomUUID();
      reason = '签名或完整包无法验证，请核对公钥、发布附件、磁盘与网络。';
      const candidate = await stage({ target, directory: path.join(state, `candidate-${slot}`), publicKey: config.update.publicKey, fetchImpl });
      record = { ...record, slot, version: target.version, targetRevision: target.revision, digest: candidate.digest };
    }
    requireHost(record.version === target.version && record.targetRevision === target.revision, 'release changed');
    const { build, stagedDir } = verifiedCandidate(state, record, config.update.publicKey);
    let drainedPlugins;
    const check = async ({ currentDir, phase, runningPlugins }) => {
      requireHost(currentDir === root && activeRoot(hostDir) === root, 'installation changed');
      verifiedCandidate(state, record, config.update.publicKey);
      let pluginReview;
      const report = await preflight({ root, current, candidateRoot: stagedDir, build, stageDir: state,
        dataDir: path.join(root, 'data'), pluginsDir: path.join(root, 'plugins'), phase,
        runningPlugins: phase === 'initial' ? heartbeat(root, config, current)?.plugins : runningPlugins ?? drainedPlugins,
        onUserPlugins(ids) {
          // A bounded private sample fits the 32 KiB receipt limit. Bind the
          // entire set, including anything outside that sample, to preview.
          if (ids.length) pluginReview = { count: ids.length, ids: ids.slice(0, 64), digest: hash(JSON.stringify(ids)) };
        } });
      if (!report.ok) reason = report.issues[0];
      else if (apply && (pluginReview?.digest !== previous.pluginReview?.digest || (bot && pluginReview))) {
        reason = '需要人工核对的用户插件有变化，请在宿主重新预览并确认后台写入。';
        return { ok: false, issues: [reason] };
      } else if (!apply && pluginReview) {
        record = { ...record, pluginReview, reason: reviewReason(pluginReview.count) };
        persist(record);
      }
      return report;
    };
    const authorized = () => activeRoot(hostDir) === root && hash(JSON.stringify(JSON.parse(trusted(path.join(hostDir, 'host.json'))))) === fingerprint
      && (!bot || (permitted(policy, config.update, current, record, req.automatic, Date.now())
        && validRequest(req, current, channel, Date.now(), true) && JSON.stringify(request()) === JSON.stringify(req)));
    const idle = async () => {
      requireHost(authorized(), 'authority changed');
      if (!alive(root, config, current, false)) return false;
      const dir = controlDir(root);
      const since = Date.now();
      writeRecord(dir, 'drain.json', { revision, until: since + 900000 }, 0o644);
      lease = dir;
      for (let i = 0; i < 20; i++) {
        await delay(250);
        const pulse = alive(root, config, current, true, since);
        if (!pulse) continue;
        drainedPlugins = pulse.plugins;
        requireHost(authorized(), 'authority changed');
        persist({ ...record, phase: 'applying', reason: '即将停机复核、快照与切换。' });
        return true;
      }
      return false;
    };
    reason = '未通过宿主演练，请核对依赖、隔离环境及服务状态。';
    const outcome = await activateUpdate({ hostDir, stagedDir, current, target: build, preflight: check, idle, rehearseOnly: !apply });
    if (outcome.status === 'busy') return persist({ ...record, phase: apply ? (bot ? 'waiting' : 'ready') : 'failed', reason: '宿主繁忙或尚未排空，未停机。' });
    if (outcome.status === 'rehearsed' && !apply) return persist({ ...record, phase: 'ready', reason: '验签、预检和离线演练已通过。' });
    uncertain = true;
    const next = activeRoot(hostDir);
    requireHost(outcome.status === 'activated' && readInstalled(next).revision === build.revision, 'active release mismatch');
    const verified = publish(host, next, policy, { ...base, phase: 'verified', reason: outcome.reason,
      revision: build.revision, seenAt: Date.now(), acknowledged: req?.nonce });
    uncertain = false;
    return verified;
  } catch (error) {
    uncertain ||= error?.code === 'UPDATE_MANUAL' || exists(journal);
    if (uncertain) return publish(host, activeRoot(hostDir), policy, { ...record, revision: readInstalled(activeRoot(hostDir)).revision,
      phase: 'blocked', manual: true, reason: manual });
    if (error?.code === 'UPDATE_ROLLED_BACK') return persist({ ...record, phase: 'rolled-back', reason: rolledBack });
    return persist({ ...record, phase: 'blocked', reason });
  } finally {
    if (lease && !uncertain) writeRecord(lease, 'drain.json', { revision, until: 0 }, 0o644);
  }
}

export async function runHost({ hostDir, command, confirm, fetchImpl }) {
  requireHost(['check', 'preview', 'apply', 'recover', 'tick'].includes(command) && (command !== 'apply' || digest(confirm)), 'invalid host command');
  return withControllerLock(hostDir, host => execute(host, command, confirm, fetchImpl));
}
