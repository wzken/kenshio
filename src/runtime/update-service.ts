import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../plugin-kit.ts';
import { inMaintenanceWindow, stablePatch, validWindow, versionChannel, type UpdateAction, type UpdateBuild, type UpdateChannel, type UpdateMode, type UpdateStatus, type UpdateTarget } from '../shared/update.ts';
import { discover } from './update-discovery.ts';

const hour = 3_600_000;
const channels = new Set<UpdateChannel>(['stable', 'beta', 'dev']);
const modes = new Set<UpdateMode>(['manual', 'notify', 'auto']);
const sha = /^[a-f0-9]{40}$/u;
const hash = /^[a-f0-9]{64}$/u;
const hostPhases = new Set(['idle', 'preparing', 'ready', 'waiting', 'applying', 'verified', 'failed', 'blocked', 'rolled-back']);
const activePhases = new Set(['checking', 'preparing', 'waiting', 'applying']);
export class UpdateError extends Error {
  readonly statusCode: number;
  constructor(message: string, status = 409) { super(message); this.statusCode = status; }
}

export interface UpdateHostStatus {
  revision: string;
  at: number;
  channel: 'stable' | 'beta';
  autoAllowed: boolean;
  allowApply: boolean;
  allowRequests?: boolean;
  manual?: boolean;
  window?: string;
  phase: UpdateStatus['phase'];
  targetRevision?: string;
  digest?: string;
  acknowledged?: string;
  reason?: string;
}
interface State {
  version: string;
  revision: string | null;
  channel: UpdateChannel;
  mode: UpdateMode;
  checkedAt?: number;
  target?: UpdateTarget;
  etag?: string;
  failed?: boolean;
  blocked?: string;
  snoozedUntil?: number;
  nextCheck?: number;
  failures?: number;
  pending?: { nonce: string; at: number; action: 'prepare' | 'apply' };
}

/** Bind the UI decision to one immutable release, not a moving channel. */
export function discoveryId(target: Pick<UpdateTarget, 'revision' | 'version' | 'channel'>) {
  return createHash('sha256').update(JSON.stringify([target.channel, target.version, target.revision])).digest('hex');
}
function validTarget(t: UpdateTarget): boolean {
  return !!t && typeof t.revision === 'string' && sha.test(t.revision) && typeof t.version === 'string' && !!versionChannel(t.version)
    && (t.channel === 'dev' || t.channel === versionChannel(t.version)) && t.id === discoveryId(t)
    && typeof t.notes === 'string' && t.notes.length <= 2000
    && t.url === `https://github.com/wzken/kenshio/${t.channel === 'dev' ? `commit/${t.revision}` : `releases/tag/v${t.version}`}`;
}
function readSmall<T>(dir: string, name: string): T | undefined {
  const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory()) throw new Error('更新目录不可用');
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32_768) throw new Error('更新记录无效');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}
function parseAction(raw: UpdateAction) {
  const keys = raw && typeof raw === 'object' ? Object.keys(raw) : [];
  if (keys.length && keys.includes('action')) {
    if (raw.action === 'check' && keys.length === 1) return;
    if (raw.action === 'settings' && keys.length === 3 && raw.channel && raw.mode && channels.has(raw.channel) && modes.has(raw.mode)) return;
    if (['prepare', 'apply', 'defer'].includes(raw.action) && keys.length === 2 && typeof raw.targetId === 'string' && hash.test(raw.targetId)) return;
  }
  throw new UpdateError('无效的更新请求，请刷新后重试。', 400);
}

export function createUpdateService(options: {
  root: string; current: UpdateBuild; now?: () => number; discovery?: typeof discover; safeMode?: boolean;
}) {
  const { root, current } = options;
  const dir = path.join(root, 'data', 'updates');
  const control = path.join(root, 'update-control');
  const now = options.now ?? Date.now;
  const lifetime = new AbortController();
  const base = { version: current.version, revision: current.revision };
  const defaults: State = { ...base, channel: 'stable', mode: 'notify' };
  let state = defaults;
  let damaged = false;
  let checking: Promise<UpdateStatus> | undefined;
  let lastManual = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const saved = readSmall<State>(dir, 'preferences.json');
    if (saved !== undefined) {
      if (!saved || !modes.has(saved.mode) || !channels.has(saved.channel)
        || (saved.target !== undefined && !validTarget(saved.target))
        || (saved.pending !== undefined && (!saved.pending || !['apply', 'prepare'].includes(saved.pending.action)
          || typeof saved.pending.nonce !== 'string' || !Number.isSafeInteger(saved.pending.at)))
        || (saved.blocked !== undefined && typeof saved.blocked !== 'string')
        || [saved.nextCheck, saved.snoozedUntil, saved.checkedAt, saved.failures].some(x => x !== undefined && !Number.isSafeInteger(x))) {
        throw new Error('偏好不可用');
      }
      state = saved.version === base.version && saved.revision === base.revision ? saved
        : { ...defaults, channel: saved.channel, mode: saved.mode };
    }
  } catch { damaged = true; }

  function host(): UpdateHostStatus | undefined {
    if (current.distribution !== 'archive' || !current.revision || options.safeMode) return;
    try {
      const data = readSmall<UpdateHostStatus>(control, 'status.json');
      if (!data || data.revision !== current.revision || !Number.isSafeInteger(data.at) || now() < data.at || now() - data.at > 5 * 60_000
        || !['stable', 'beta'].includes(data.channel) || !hostPhases.has(data.phase)
        || typeof data.allowApply !== 'boolean' || typeof data.autoAllowed !== 'boolean'
        || (data.reason !== undefined && typeof data.reason !== 'string')
        || (data.window !== undefined && !validWindow(data.window))) return;
      return data;
    } catch { return; }
  }
  function save(next: State) {
    if (damaged || lifetime.signal.aborted) throw new UpdateError('更新状态不可写，请检查维护服务。', 503);
    const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new UpdateError('更新目录不可用，请检查挂载。', 503);
    writeJsonAtomic(path.join(dir, 'preferences.json'), next);
    state = next;
  }
  function status(): UpdateStatus {
    const live = host();
    const { channel, mode, checkedAt, snoozedUntil, pending } = state;
    const t = state.target;
    const target = t && { id: t.id, version: t.version, revision: t.revision, channel: t.channel, notes: t.notes, url: t.url };
    const matched = !!target && live?.targetRevision === target.revision && live.channel === channel;
    const managed = live?.allowRequests === true && live.channel === channel;
    let phase: UpdateStatus['phase'] = target ? 'available' : checkedAt ? 'current' : 'idle';
    let reason: string | undefined;
    if (state.blocked) { phase = 'blocked'; reason = state.blocked; }
    else if (state.failed) { phase = 'failed'; reason = '暂时无法核对 GitHub，保留当前版本。请检查连接后重试。'; }
    else if (target && !managed) reason = target.channel === 'dev' ? '开发版仅供预览，请在独立目录核对提交。'
      : current.distribution === 'docker' ? '请在原 Compose 项目核对镜像与挂载后更新。'
      : '此安装未接入对应渠道的宿主更新程序，请按部署方式更新。';
    if (live?.phase === 'verified' && !target && !state.failed && !state.blocked) {
      phase = 'verified'; reason = live.reason?.slice(0, 240) || '宿主已确认当前版本就绪。';
    }
    if (matched && live.phase !== 'idle' && !state.failed && !state.blocked) {
      phase = live.phase;
      reason = live.reason?.slice(0, 240);
      if (live.digest && hash.test(live.digest)) target.id = live.digest;
    }
    if (pending && live?.acknowledged !== pending.nonce) {
      if (now() - pending.at < 5 * 60_000 && live) {
        phase = pending.action === 'apply' ? 'waiting' : 'preparing';
        reason = '请求已提交，等待宿主核实。';
      } else { phase = 'failed'; reason = '未能核实宿主回执，请在部署主机查看状态，不要重复提交。'; }
    }
    if (checking) phase = 'checking';
    if (live?.manual === true) { phase = 'blocked'; reason = '上次切换结果未确认，请在宿主核对事务，禁止重试或倒库。'; }
    if (damaged) { phase = 'blocked'; reason = '本地更新记录损坏，已停止自动检查。请先核对原记录。'; }
    const compatible = matched && !!live.digest && hash.test(live.digest) && ['ready', 'waiting', 'applying'].includes(phase);
    return { current: { ...current }, channel, mode, checkedAt, snoozedUntil, phase, reason, target,
      hostManaged: managed, autoAllowed: managed && !!live?.autoAllowed && !!live.window && live.allowApply && live.channel === 'stable', window: live?.window,
      compatibility: compatible ? 'compatible' : matched && phase === 'blocked' ? 'incompatible' : 'unknown',
      canPrepare: managed && !!target && target.channel !== 'dev' && phase === 'available',
      canApply: managed && !!live?.allowApply && compatible && phase === 'ready' };
  }
  function submit(action: 'prepare' | 'apply', target: UpdateTarget, automatic: boolean) {
    const pending = { nonce: randomUUID(), at: now(), action };
    const previous = state;
    save({ ...state, pending });
    try {
      // This mailbox is untrusted input to the host. It carries no paths,
      // URLs, arguments, approval secrets, or commands.
      writeJsonAtomic(path.join(dir, 'request.json'), { ...pending, automatic, channel: state.channel,
        revision: current.revision, targetRevision: target.revision, version: target.version, targetId: target.id });
    } catch (err) { save(previous); throw err; }
    return status();
  }
  async function check() {
    const controller = lifetime.signal;
    const { channel } = state;
    try {
      const result = await (options.discovery ?? discover)({ channel, current, etag: state.etag, signal: controller });
      controller.throwIfAborted();
      const target = result.state === 'unchanged' ? state.target : result.target && { ...result.target, id: discoveryId(result.target) };
      if (target && !validTarget(target)) throw new Error('无效更新');
      const blocked = result.state === 'blocked' || result.state === 'diverged';
      save({ ...base, mode: state.mode, channel, target, checkedAt: now(), etag: blocked ? undefined : result.etag,
        nextCheck: now() + 12 * hour + Math.floor(Math.random() * 30 * 60_000),
        snoozedUntil: target && target.id === state.target?.id ? state.snoozedUntil : undefined,
        blocked: blocked ? result.reason ?? '当前版本无法自动更新，请检查安装来源。' : undefined });
    } catch {
      controller.throwIfAborted();
      const failures = Math.min(7, (state.failures ?? 0) + 1);
      save({ ...state, failed: true, failures, etag: undefined, nextCheck: now() + Math.min(24 * hour, (2 ** failures) * 15 * 60_000) });
    }
  }
  function refresh() {
    checking ??= check().finally(() => { checking = undefined; }).then(status);
    return checking;
  }
  async function act(action: UpdateAction): Promise<UpdateStatus> {
    parseAction(action);
    if (lifetime.signal.aborted || damaged) throw new UpdateError('更新服务暂不可用，请检查本机更新记录。', 503);
    if (checking && action.action === 'check') return checking;
    const view = status();
    if (activePhases.has(view.phase)) throw new UpdateError('有更新操作正在进行，请等待本次操作完成。');
    if (action.action === 'settings') {
      if (action.mode === 'auto' && (!view.autoAllowed || action.channel !== 'stable')) throw new UpdateError('宿主未允许此渠道自动安装。', 403);
      const switched = state.channel !== action.channel;
      save({ ...(switched ? defaults : state), mode: action.mode!, channel: action.channel! });
      return status();
    }
    if (action.action === 'check') {
      if (now() - lastManual < 15_000) throw new UpdateError('检查过于频繁，请稍后重试。', 429);
      lastManual = now();
      return refresh();
    }
    if (!view.target || action.targetId !== view.target.id) throw new UpdateError('目标版本已变化，请刷新后重新确认。');
    if (action.action === 'defer') {
      save({ ...state, snoozedUntil: now() + 24 * hour });
      return status();
    }
    if (action.action === 'prepare' ? !view.canPrepare : !view.canApply) throw new UpdateError('当前不能进行此操作，请重新检查更新。');
    return submit(action.action, view.target, false);
  }
  async function tick() {
    if (lifetime.signal.aborted || damaged || options.safeMode || state.mode === 'manual') return;
    let view = status();
    if (activePhases.has(view.phase) || (state.pending && view.phase === 'failed')) return;
    if (!state.nextCheck || state.nextCheck <= now()) view = await refresh();
    if (view.mode !== 'auto' || !view.autoAllowed || !view.window || !view.target || (view.snoozedUntil ?? 0) > now()
      || !stablePatch(current.version, view.target.version) || !inMaintenanceWindow(view.window, now())) return;
    if (view.canPrepare) submit('prepare', view.target, true);
    else if (view.canApply) submit('apply', view.target, true);
  }
  function start() {
    if (timer || lifetime.signal.aborted || options.safeMode || current.distribution === 'unknown') return;
    const run = async () => {
      try { await tick(); } catch { /* No external failure may prevent startup or ordinary chat. */ }
      if (!lifetime.signal.aborted) { timer = setTimeout(run, 60_000); timer.unref(); }
    };
    timer = setTimeout(run, 90_000 + Math.floor(Math.random() * 30_000));
    timer.unref();
  }
  function stop() { clearTimeout(timer); lifetime.abort(); }
  return { status, act, start, stop, tick };
}
