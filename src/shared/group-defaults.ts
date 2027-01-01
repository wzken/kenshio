import type { Participation } from './social.ts';

/** New rooms only. Keep this separate from config normalization: reading an
 * existing policy or switching styles must never change that room's limits. */
export function newGroupDefaults(mode: Participation | undefined) {
  if (mode !== 'natural' && mode !== 'lively') return;
  return {
    hourlyQuota: mode === 'natural' ? 4 : 8,
    dailyQuota: mode === 'natural' ? 20 : 40,
    cooldownMinutes: mode === 'natural' ? 5 : 2,
    quietHours: { start: '23:00', end: '08:00' },
    rhythm: { enabled: true },
    hush: { enabled: true },
  };
}

export function groupLimitSummary(policy: {
  hourlyQuota: number;
  dailyQuota: number;
  cooldownMinutes: number;
}) {
  const interval = policy.cooldownMinutes > 0 ? `间隔至少 ${policy.cooldownMinutes} 分钟` : '不设发言间隔';
  return `主动发言每小时最多 ${policy.hourlyQuota} 次、24 小时最多 ${policy.dailyQuota} 次，${interval}。`;
}
