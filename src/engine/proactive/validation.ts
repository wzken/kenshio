import { SAFE_SCOPE_KEY_RE } from '../../ledger/scope-key.ts';

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

interface NumericFieldRule {
  key: string;
  min: number;
  max: number;
  integer: boolean;
}

const PROACTIVE_BOOLEAN_FIELDS: Readonly<Record<string, readonly string[]>> = {
  '': ['enabled'],
  rhythm: ['enabled'],
  followUp: ['enabled'],
  unansweredQuestion: ['enabled'],
  memorySurprise: ['enabled'],
  interest: ['enabled'],
  icebreak: ['enabled'],
  judge: ['enabled', 'gateBySignals'],
  actions: ['allowReact', 'allowMeme', 'antiAssistantTone'],
  hush: ['enabled'],
};

const PROACTIVE_NUMERIC_FIELDS: Readonly<Record<string, readonly NumericFieldRule[]>> = {
  '': [
    { key: 'maxUnanswered', min: 0, max: 1000, integer: true },
    { key: 'cooldownMinutes', min: 0, max: 10080, integer: true },
    { key: 'hourlyQuota', min: 0, max: 1000, integer: true },
    { key: 'dailyQuota', min: 0, max: 10000, integer: true },
    { key: 'minScore', min: 0, max: 1, integer: false },
  ],
  rhythm: [
    { key: 'windowSec', min: 30, max: 1800, integer: true },
    { key: 'busyMsgsPerMin', min: 1, max: 60, integer: true },
    { key: 'minPauseSec', min: 0, max: 3600, integer: true },
    { key: 'maxPauseSec', min: 60, max: 86400, integer: true },
  ],
  followUp: [
    { key: 'minSilenceMinutes', min: 0, max: 10080, integer: true },
  ],
  unansweredQuestion: [
    { key: 'minSilenceSec', min: 0, max: 86400, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  memorySurprise: [
    { key: 'minRecallScore', min: 0.1, max: 1, integer: false },
    { key: 'dedupRecentMessages', min: 1, max: 50, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  interest: [
    { key: 'threshold', min: 0.2, max: 0.95, integer: false },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  icebreak: [
    { key: 'minSilenceMinutes', min: 10, max: 10080, integer: true },
    { key: 'boost', min: 0, max: 1, integer: false },
  ],
  judge: [
    { key: 'maxRisk', min: 0, max: 5, integer: false },
  ],
  actions: [
    { key: 'reactDailyQuota', min: 0, max: 200, integer: true },
    { key: 'reactCooldownMinutes', min: 0, max: 1440, integer: true },
    { key: 'memeMinConfidence', min: 0, max: 1, integer: false },
    { key: 'chimeMaxChars', min: 20, max: 300, integer: true },
    { key: 'followUpMaxChars', min: 40, max: 600, integer: true },
  ],
  hush: [
    { key: 'windowSec', min: 30, max: 1800, integer: true },
    { key: 'cooldownMinutes', min: 10, max: 10080, integer: true },
    { key: 'maxMessageChars', min: 6, max: 80, integer: true },
  ],
};

const PROACTIVE_EXTRA_FIELDS: Readonly<Record<string, readonly string[]>> = {
  '': ['allowedScopes', 'timezone', 'suppressedUntil', 'participation'],
  rhythm: ['busyAction'],
  interest: ['matcher', 'topics'],
  judge: ['mode'],
  actions: ['reactEmojiIds'],
  hush: ['keywords'],
};

const PROACTIVE_SECTIONS = Object.keys(PROACTIVE_BOOLEAN_FIELDS).filter(Boolean);
const allowedFields = (section: string) => new Set([
  ...(PROACTIVE_BOOLEAN_FIELDS[section] ?? []),
  ...(PROACTIVE_NUMERIC_FIELDS[section] ?? []).map(({ key }) => key),
  ...(PROACTIVE_EXTRA_FIELDS[section] ?? []),
  ...(section === '' ? ['quietHours', ...PROACTIVE_SECTIONS] : []),
]);

export class ProactiveTimezoneError extends TypeError {}

const clocks = new Map<string, Intl.DateTimeFormat | undefined>();

// Numeric offsets are accepted by newer Intl implementations but are not zone names.
export function proactiveClockFormatter(value: unknown): Intl.DateTimeFormat | undefined {
  if (typeof value !== 'string') return;
  const zone = value.trim();
  if (!zone || zone.length > 64 || /^[+\-−]/u.test(zone)) return;
  if (clocks.has(zone)) return clocks.get(zone);
  let clock: Intl.DateTimeFormat | undefined;
  try {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch { /* Invalid zone; never substitute UTC. */ }
  if (clocks.size >= 64) clocks.delete(clocks.keys().next().value!);
  clocks.set(zone, clock);
  return clock;
}

export const validProactiveTimezone = (value: unknown) => !!proactiveClockFormatter(value);

function proactiveClock(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 23;
  if (typeof value !== 'string') return false;
  const match = /^(\d{1,2})(?::00)?$/.exec(value.trim());
  if (!match) return false;
  const hour = Number(match[1]);
  return hour >= 0 && hour <= 23;
}

function validateProactiveSection(
  input: Record<string, unknown>,
  section: string,
  errors: string[],
): Record<string, unknown> | undefined {
  const raw = input[section];
  if (raw === undefined) return undefined;
  const value = plainRecord(raw);
  if (!value) {
    errors.push(`${section} must be an object`);
    return undefined;
  }
  const allowed = allowedFields(section);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    errors.push(`${section} contains unsupported fields`);
  }
  for (const key of PROACTIVE_BOOLEAN_FIELDS[section] ?? []) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      errors.push(`${section}.${key} must be boolean`);
    }
  }
  for (const rule of PROACTIVE_NUMERIC_FIELDS[section] ?? []) {
    const field = value[rule.key];
    if (field === undefined) continue;
    if (typeof field !== 'number' || !Number.isFinite(field) || (rule.integer && !Number.isInteger(field))) {
      errors.push(`${section}.${rule.key} must be ${rule.integer ? 'an integer' : 'a number'} ${rule.min}-${rule.max}`);
      continue;
    }
    if (field < rule.min || field > rule.max) {
      errors.push(`${section}.${rule.key} must be ${rule.min}-${rule.max}`);
    }
  }
  return value;
}

/**
 * 主动回复 2.0 配置白名单校验：已知字段严格拒绝非法类型/越界；
 * 未知字段一律拒绝，成功时返回已校验的输入。
 */
export function validateProactiveConfig(raw: unknown): { input: Record<string, unknown> } | { error: string; invalidTimezone?: true } {
  const input = plainRecord(raw);
  if (!input) return { error: 'config required' };
  const allowed = allowedFields('');
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    return { error: 'config contains unsupported fields' };
  }
  const errors: string[] = [];

  if (input.participation !== undefined && input.participation !== 'called'
    && input.participation !== 'natural' && input.participation !== 'lively') {
    errors.push('participation must be called, natural or lively');
  }
  if (input.allowedScopes !== undefined) {
    if (!Array.isArray(input.allowedScopes)) {
      errors.push('allowedScopes must be an array');
    } else if (input.allowedScopes.length > 100) {
      errors.push('allowedScopes supports at most 100 entries');
    } else {
      for (const item of input.allowedScopes) {
        if (typeof item !== 'string' || !SAFE_SCOPE_KEY_RE.test(item.trim())) {
          errors.push('allowedScopes contains invalid scopeKey');
          break;
        }
      }
    }
  }
  if (input.timezone !== undefined && !validProactiveTimezone(input.timezone)) {
    return { error: 'timezone must be a valid IANA time zone', invalidTimezone: true };
  }
  if (input.suppressedUntil !== undefined && input.suppressedUntil !== null) {
    if (
      typeof input.suppressedUntil !== 'number'
      || !Number.isSafeInteger(input.suppressedUntil)
      || input.suppressedUntil < 0
    ) {
      errors.push('suppressedUntil must be null or a non-negative integer timestamp');
    }
  }
  if (input.quietHours !== undefined) {
    const quiet = plainRecord(input.quietHours);
    if (!quiet) {
      errors.push('quietHours must be {start,end}');
    } else {
      if (Object.keys(quiet).some((key) => key !== 'start' && key !== 'end' && key !== 'timezone')) {
        errors.push('quietHours contains unsupported fields');
      }
      if (!proactiveClock(quiet.start) || !proactiveClock(quiet.end)) {
        errors.push('quietHours start/end must be hours 0-23');
      }
      if (quiet.timezone !== undefined && !validProactiveTimezone(quiet.timezone)) {
        return { error: 'quietHours.timezone must be a valid IANA time zone', invalidTimezone: true };
      }
    }
  }

  for (const key of PROACTIVE_BOOLEAN_FIELDS[''] ?? []) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      errors.push(`${key} must be boolean`);
    }
  }
  for (const rule of PROACTIVE_NUMERIC_FIELDS[''] ?? []) {
    const value = input[rule.key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || (rule.integer && !Number.isInteger(value))) {
      errors.push(`${rule.key} must be ${rule.integer ? 'an integer' : 'a number'} ${rule.min}-${rule.max}`);
    } else if (value < rule.min || value > rule.max) {
      errors.push(`${rule.key} must be ${rule.min}-${rule.max}`);
    }
  }

  const sections = new Map<string, Record<string, unknown> | undefined>();
  for (const section of PROACTIVE_SECTIONS) {
    sections.set(section, validateProactiveSection(input, section, errors));
  }

  const rhythm = sections.get('rhythm');
  if (
    rhythm &&
    typeof rhythm.minPauseSec === 'number' &&
    typeof rhythm.maxPauseSec === 'number' &&
    rhythm.maxPauseSec < rhythm.minPauseSec
  ) {
    errors.push('rhythm.maxPauseSec must be greater than or equal to rhythm.minPauseSec');
  }
  if (rhythm?.busyAction !== undefined && rhythm.busyAction !== 'silent' && rhythm.busyAction !== 'react_only') {
    errors.push('rhythm.busyAction must be silent or react_only');
  }

  const interest = sections.get('interest');
  if (interest?.matcher !== undefined && interest.matcher !== 'auto' && interest.matcher !== 'keyword') {
    errors.push('interest.matcher must be auto or keyword');
  }
  if (interest?.topics !== undefined) {
    if (!Array.isArray(interest.topics)) {
      errors.push('interest.topics must be an array');
    } else if (interest.topics.length > 30) {
      errors.push('interest.topics supports at most 30 entries');
    } else {
      for (const topic of interest.topics) {
        if (typeof topic !== 'string' || topic.trim().length < 1 || topic.trim().length > 40) {
          errors.push('interest.topics entries must be strings of 1-40 characters');
          break;
        }
      }
    }
  }

  const judge = sections.get('judge');
  if (judge?.mode !== undefined && judge.mode !== 'worth' && judge.mode !== 'risk') {
    errors.push('judge.mode must be worth or risk');
  }

  const actions = sections.get('actions');
  if (actions?.reactEmojiIds !== undefined) {
    if (!Array.isArray(actions.reactEmojiIds)) {
      errors.push('actions.reactEmojiIds must be an array');
    } else if (actions.reactEmojiIds.length > 20) {
      errors.push('actions.reactEmojiIds supports at most 20 entries');
    } else {
      for (const emoji of actions.reactEmojiIds) {
        if (typeof emoji !== 'string' || emoji.trim().length < 1 || emoji.trim().length > 64) {
          errors.push('actions.reactEmojiIds entries must be strings of 1-64 characters');
          break;
        }
      }
    }
  }

  const hush = sections.get('hush');
  if (hush?.keywords !== undefined) {
    if (!Array.isArray(hush.keywords)) {
      errors.push('hush.keywords must be an array');
    } else if (hush.keywords.length > 40) {
      errors.push('hush.keywords supports at most 40 entries');
    } else {
      for (const keyword of hush.keywords) {
        if (typeof keyword !== 'string' || keyword.trim().length < 1 || keyword.trim().length > 20) {
          errors.push('hush.keywords entries must be strings of 1-20 characters');
          break;
        }
      }
    }
  }

  if (errors.length > 0) return { error: errors[0]! };
  return { input };
}
