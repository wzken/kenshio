import type { UpdateAction, UpdateChannel, UpdateMode, UpdateStatus } from '../../../src/shared/update.ts';
import { api } from './utils.ts';

export const channels: Record<UpdateChannel, string> = { stable: '稳定版', beta: '测试版', dev: '开发版' };
export const modes: Record<UpdateMode, string> = { manual: '手动检查', notify: '更新提醒', auto: '自动更新' };
export const phases: Record<UpdateStatus['phase'], string> = {
  idle: '尚未检查', checking: '正在检查更新', current: '已是最新版本', available: '发现新版本',
  preparing: '正在准备更新', ready: '更新已就绪', waiting: '等待服务空闲', applying: '正在更新并重启',
  verified: '重启后验证通过', blocked: '暂不能更新', failed: '更新未完成', 'rolled-back': '已回退到原版本',
};

export function updateOptions(status: UpdateStatus, now = Date.now()) {
  const { phase, target, hostManaged, compatibility } = status;
  const active = ['checking', 'preparing', 'waiting', 'applying'].includes(phase);
  const remindable = Boolean(target && ['available', 'blocked', 'failed', 'ready'].includes(phase));
  const snoozed = (status.snoozedUntil ?? 0) > now;
  return {
    active, snoozed, remind: remindable && !snoozed,
    auto: hostManaged && status.autoAllowed,
    prepare: Boolean(hostManaged && target && target.channel !== 'dev' && phase === 'available' && status.canPrepare && compatibility !== 'incompatible'),
    apply: Boolean(hostManaged && target && phase === 'ready' && status.canApply && compatibility === 'compatible'),
  };
}

// Only link to the official project; a release note is never HTML or a download instruction.
export function releasePage(url?: string) {
  const releases = 'https://github.com/wzken/kenshio/releases';
  return url && /^https:\/\/github\.com\/wzken\/kenshio\/(?:releases\/tag\/v[0-9][a-z0-9.-]+|commit\/[0-9a-f]{40})$/i.test(url)
    ? url : releases;
}

export async function requestUpdateStatus(action?: UpdateAction, signal?: AbortSignal) {
  const result = await api<UpdateStatus>(action ? 'POST' : 'GET', '/api/updates', action, {}, signal);
  const current = result?.current;
  const target = result?.target;
  // A proxy can serve an HTML startup page with HTTP 200 while the instance is restarting.
  if (!current || typeof current.version !== 'string' || !current.version || !Object.hasOwn(channels, current.channel)
    || !(current.revision === null || typeof current.revision === 'string')
    || ![current.ledgerSchema, current.pluginContract].every(Number.isSafeInteger)
    || !['source', 'archive', 'docker', 'unknown'].includes(current.distribution)
    || !Object.hasOwn(channels, result.channel) || !Object.hasOwn(modes, result.mode) || !Object.hasOwn(phases, result.phase)
    || !['compatible', 'incompatible', 'unknown'].includes(result.compatibility)
    || ![result.canPrepare, result.canApply, result.hostManaged, result.autoAllowed].every(flag => typeof flag === 'boolean')
    || ![result.reason, result.window].every(value => value === undefined || typeof value === 'string')
    || ![result.checkedAt, result.snoozedUntil].every(value => value === undefined || Number.isSafeInteger(value))
    || (target !== undefined && (!target?.id || !/^[a-f0-9]{64}$/.test(target.id) || !/^[a-f0-9]{40}$/.test(target.revision) || !Object.hasOwn(channels, target.channel)
      || ![target.id, target.version, target.revision, target.notes, target.url].every(value => typeof value === 'string')))) {
    throw new Error('更新状态不完整');
  }
  return result;
}
