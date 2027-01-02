/** Public data only: never include host paths, credentials, or raw provider errors. */
export type UpdateChannel = 'stable' | 'beta' | 'dev';
export type UpdateMode = 'manual' | 'notify' | 'auto';
export interface UpdateBuild {
  version: string;
  revision: string | null;
  channel: UpdateChannel;
  ledgerSchema: number;
  pluginContract: number;
  distribution: 'source' | 'archive' | 'docker' | 'unknown';
}
export interface UpdateTarget {
  id: string;
  version: string;
  revision: string;
  channel: UpdateChannel;
  notes: string;
  url: string;
}
export interface UpdateStatus {
  current: UpdateBuild;
  channel: UpdateChannel;
  mode: UpdateMode;
  phase: 'idle' | 'checking' | 'current' | 'available' | 'preparing' | 'ready' | 'waiting' | 'applying' | 'verified' | 'blocked' | 'failed' | 'rolled-back';
  compatibility: 'unknown' | 'compatible' | 'incompatible';
  checkedAt?: number;
  reason?: string;
  target?: UpdateTarget;
  hostManaged: boolean;
  autoAllowed: boolean;
  window?: string;
  snoozedUntil?: number;
  canPrepare: boolean;
  canApply: boolean;
}
export interface UpdateAction {
  action: 'check' | 'prepare' | 'apply' | 'defer' | 'settings';
  targetId?: string;
  channel?: UpdateChannel;
  mode?: UpdateMode;
}

export function versionChannel(version: string): UpdateChannel | undefined {
  const match = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-(dev|beta|rc)(?:\.(?:0|[1-9]\d{0,8}))?)?$/u.exec(version);
  return !match ? undefined : match[1] === 'dev' ? 'dev' : match[1] ? 'beta' : 'stable';
}

export function stablePatch(from: string, to: string): boolean {
  return versionChannel(from) === 'stable' && versionChannel(to) === 'stable'
    && from.slice(0, from.lastIndexOf('.')) === to.slice(0, to.lastIndexOf('.'))
    && Number(to.split('.')[2]) > Number(from.split('.')[2]);
}

export function validWindow(window: string): boolean {
  return typeof window === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d UTC$/.test(window)
    && window.slice(0, 5) !== window.slice(6, 11);
}

/** End is exclusive. No implicit all-day window, even when the endpoints coincide. */
export function inMaintenanceWindow(window: string, time: number): boolean {
  if (!validWindow(window)) return false;
  const [start, end] = window.slice(0, 11).split('-');
  const clock = new Date(time).toISOString().slice(11, 16);
  return start < end ? clock >= start && clock < end : start > end && (clock >= start || clock < end);
}
