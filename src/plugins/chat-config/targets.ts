import { isDeepStrictEqual } from 'node:util';
import type {
  ApprovalDiffEntry,
  ApprovalProposalApplication,
  Context,
  ScopeKey,
  UnifiedMessageEvent,
} from '../../contracts.ts';
import { DEFAULT_PERSONA_ID, turnPersonaContexts } from '../../engine/persona-resolve.ts';
import { changesParticipation, sanitizeProactiveConfig } from '../../engine/proactive/config.ts';
import { scopeKeyOf } from '../../engine/scope.ts';
import { SAFE_SCOPE_KEY_RE } from '../../ledger/privacy.ts';
import { createProactiveConfigStore } from '../../ledger/proactive-config.ts';
import { readSystemSettings } from '../../runtime/system-settings.ts';
import { configDiff, mergePatch } from './diff.ts';

export const TARGETS = ['proactive', 'persona_memory', 'pipeline', 'subagent'] as const;
type Target = typeof TARGETS[number];

export interface TargetInput {
  target: Target;
  scopeKey?: string;
  personaId?: string;
}

interface TargetSnapshot {
  label: string;
  fields: Record<string, unknown>;
  propose(patch: Record<string, unknown>): ChangeProposal;
}

interface ChangeProposal {
  diff: ApprovalDiffEntry[];
  apply(): ApprovalProposalApplication | Promise<ApprovalProposalApplication>;
}

export class ConfigInputError extends Error {}

const PIPELINE_FIELDS = {
  wakePrefixes: 'wakePrefixes',
  chatWakePrefix: 'chatWakePrefix',
  privateWakePrefixRequired: 'privateWakePrefixRequired',
  debounceMs: 'debounceMs',
  segmentedReply: 'segmentedReply',
  replyPrefix: 'replyPrefix',
  maxToolRounds: 'maxToolTurns',
  showThinking: 'displayReasoningText',
} as const;

const SUBAGENT_PLUGIN = 'ext-subagent/index.ts';
const SUBAGENT_FIELDS = ['enableBackgroundDelegation', 'backgroundTimeoutMs', 'maxBackgroundPerSession'] as const;

function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function invalid(field: string, expected: string): never {
  throw new ConfigInputError(`${field} 必须是${expected}`);
}

function booleanField(field: string, value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalid(field, '布尔值');
}

function numberField(field: string, value: unknown, min: number, max: number): number {
  return intInRange(value, min, max) ? value : invalid(field, `${min}–${max} 的整数`);
}

function pipelinePatch(patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).map(([field, value]) => {
    switch (field) {
      case 'wakePrefixes': {
        if (!Array.isArray(value) || value.length > 32) return invalid(field, '最多 32 项的字符串数组');
        const words = Array.from(value as unknown[], (word) => {
          if (typeof word !== 'string' || word.trim().length < 1 || word.trim().length > 64 || /\p{Cc}/u.test(word)) {
            return invalid(field, '每项 1–64 字、无控制字符的字符串数组');
          }
          return word.trim();
        });
        return [field, [...new Set(words)]];
      }
      case 'chatWakePrefix':
        if (typeof value !== 'string' || value.length > 64 || /\p{Cc}/u.test(value)) {
          return invalid(field, '最多 64 字、无控制字符的字符串');
        }
        return [field, value.trim()];
      case 'privateWakePrefixRequired': return [field, booleanField(field, value)];
      case 'debounceMs': return [field, numberField(field, value, 0, 5_000)];
      case 'maxToolRounds': return [field, numberField(field, value, 0, 32)];
      case 'replyPrefix':
        if (typeof value !== 'string' || value.length > 200 || /\p{Cc}/u.test(value)) {
          return invalid(field, '最多 200 字、无控制字符的字符串');
        }
        return [field, value];
      case 'segmentedReply':
      case 'showThinking': return [field, booleanField(field, value)];
      default: throw new ConfigInputError('patch 含有不允许的流水线配置字段');
    }
  }));
}

function subagentPatch(patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).map(([field, value]) => {
    switch (field) {
      case 'enableBackgroundDelegation': return [field, booleanField(field, value)];
      case 'backgroundTimeoutMs': return [field, numberField(field, value, 15_000, 1_800_000)];
      case 'maxBackgroundPerSession': return [field, numberField(field, value, 1, 5)];
      default: throw new ConfigInputError('patch 含有不允许的后台委托配置字段');
    }
  }));
}

// Match ext-subagent's effective value normalization for settings saved outside this tool.
function backgroundNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
}

function success(label: string, requiresRestart = false): ApprovalProposalApplication {
  return { applied: true, summary: `${label}配置已保存`, requiresRestart };
}

function stale(): ApprovalProposalApplication {
  return { applied: false, error: '配置已变更，请重新查看后发起提案' };
}

export function createConfigTargets(ctx: Context) {
  const getTimezone = () => readSystemSettings(ctx.storage.dataDir).timezone;
  const proactive = createProactiveConfigStore(ctx.storage.db, undefined, getTimezone);
  const personas = ctx.cognitive.personas;
  const manager = ctx.pluginManager;

  function readPipeline(): Record<keyof typeof PIPELINE_FIELDS, unknown> {
    const config = ctx.pipeline.getConfig?.();
    if (!config) throw new ConfigInputError('流水线配置目标不可用');
    return {
      wakePrefixes: config.wakePrefixes,
      chatWakePrefix: config.chatWakePrefix,
      privateWakePrefixRequired: config.privateWakePrefixRequired,
      debounceMs: config.debounceMs,
      segmentedReply: config.segmentedReply,
      replyPrefix: config.replyPrefix,
      maxToolRounds: config.maxToolTurns,
      showThinking: config.displayReasoningText,
    };
  }

  function readSubagent() {
    const raw = manager.getConfigFields(SUBAGENT_PLUGIN, SUBAGENT_FIELDS);
    return {
      raw,
      fields: {
        enableBackgroundDelegation: raw.enableBackgroundDelegation === true,
        backgroundTimeoutMs: backgroundNumber(raw.backgroundTimeoutMs, 15_000, 1_800_000, 180_000),
        maxBackgroundPerSession: backgroundNumber(raw.maxBackgroundPerSession, 1, 5, 2),
      },
    };
  }

  function selected(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
    return Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
  }

  return function readTarget(input: TargetInput, event: UnifiedMessageEvent): TargetSnapshot {
    switch (input.target) {
      case 'proactive': {
        const scope = input.scopeKey ?? scopeKeyOf(event);
        if (!SAFE_SCOPE_KEY_RE.test(scope) || scope.length > 256) throw new ConfigInputError('scopeKey 格式无效');
        const scopeKey = scope as ScopeKey;
        const { effective, stored, version } = proactive.get(scopeKey);
        const fields = { ...effective };
        const label = `主动回复 (${scopeKey})`;
        return {
          label,
          fields: { scopeKey, config: fields },
          propose(patch) {
            const validated = sanitizeProactiveConfig(mergePatch({ ...fields, timezone: stored?.timezone }, patch));
            if ('error' in validated) throw new ConfigInputError(validated.error);
            if (changesParticipation(scopeKey, effective, validated.config)) {
              throw new ConfigInputError('请在本群或控制台单独确认群聊相处方式及启用范围');
            }
            const after = { ...validated.config, timezone: validated.config.timezone ?? getTimezone() };
            const diff = configDiff(fields, after);
            if (diff.every(({ field }) => field !== 'timezone') && stored?.timezone !== validated.config.timezone) {
              diff.push({ field: 'timezone', before: stored?.timezone ?? '系统时区', after: validated.config.timezone ?? '系统时区' });
            }
            return {
              diff,
              apply: () => proactive.replace(scopeKey, validated.config, version) ? success(label) : stale(),
            };
          },
        };
      }
      case 'persona_memory': {
        const persona = input.personaId !== undefined
          ? personas.get(input.personaId)
          : personas.get(turnPersonaContexts.get(event)?.personaId ?? '')
            ?? personas.personaForSession(scopeKeyOf(event))
            ?? personas.personaForSession(`bot:${scopeKeyOf(event).split(':')[0]}`)
            ?? personas.getDefault()
            ?? personas.get(DEFAULT_PERSONA_ID)
            ?? personas.list()[0];
        if (!persona) throw new ConfigInputError('角色不存在');
        const { id, name, memoryMode, revision } = persona;
        const label = `角色记忆 (${id})`;
        return {
          label,
          fields: { personaId: id, name, memoryMode },
          propose(patch) {
            if (Object.keys(patch).some((key) => key !== 'memoryMode')) {
              throw new ConfigInputError('patch 含有不允许的角色配置字段');
            }
            const next = patch.memoryMode;
            if (next !== 'shared' && next !== 'persona') return invalid('memoryMode', 'shared 或 persona');
            return {
              diff: configDiff({ memoryMode }, { memoryMode: next }),
              apply() {
                if (personas.get(id)?.revision !== revision) return stale();
                personas.update(id, { memoryMode: next }, { expectedRevision: revision });
                return success(label);
              },
            };
          },
        };
      }
      case 'pipeline': {
        const fields = readPipeline();
        const label = '流水线';
        return {
          label,
          fields,
          propose(patch) {
            const next = pipelinePatch(patch);
            const diff = configDiff(fields, { ...fields, ...next });
            const changed = diff.map(({ field }) => field as keyof typeof PIPELINE_FIELDS);
            const persisted = Object.fromEntries(changed.map((field) => [PIPELINE_FIELDS[field], next[field]]));
            const expected = manager.getConfigFields('pipeline', Object.keys(persisted));
            return {
              diff,
              async apply() {
                if (!isDeepStrictEqual(selected(readPipeline(), changed), selected(fields, changed))) return stale();
                const result = await manager.patchConfigFields('pipeline', persisted, expected);
                return success(label, result.requiresRestart);
              },
            };
          },
        };
      }
      case 'subagent': {
        const { raw, fields } = readSubagent();
        const label = '后台委托';
        return {
          label,
          fields,
          propose(patch) {
            const next = subagentPatch(patch);
            const diff = configDiff(fields, { ...fields, ...next });
            const changed = diff.map(({ field }) => field);
            return {
              diff,
              async apply() {
                const result = await manager.patchConfigFields(SUBAGENT_PLUGIN, selected(next, changed), selected(raw, changed));
                return success(label, result.requiresRestart);
              },
            };
          },
        };
      }
    }
  };
}
