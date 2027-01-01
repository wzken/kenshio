import { pluginLogger, type Context, type PluginConfigSchema } from '../contracts.ts';
import { createLongTermContext } from '../ledger/long-term-context.ts';
import { installLearningHolds } from '../ledger/learning-holds.ts';
import { personaLearningWindow } from '../ledger/persona-learning-window.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { startAccessLifecycle } from '../ledger/access-lifecycle.ts';
import { pluginConfigNumberError } from '../plugin-config-number.ts';
import { MEMORY_ROUTES } from '../studio/cognitive-api.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';
import { installMemoryEval } from '../studio/memory-eval.ts';
import { installMemoryCost } from '../studio/memory-cost.ts';
import { installQualityRetention } from '../ledger/quality.ts';
import { installMemoryDialogs } from '../engine/memory-dialog.ts';
import { DEFAULT_DISTILL_INTERVAL_MS, installMemoryDistill, type MemoryDistillConfig } from './memory-distill.ts';
import { installMemoryCommands } from './memory-ledger.ts';
import { installMemoryRecall, type MemoryRecallConfig } from './memory-recall.ts';

export const name = 'memory-system';
export const inject = ['storage', 'cognitive', 'sessionAccess', 'llm', 'pipeline'];
export const studioRoutes = MEMORY_ROUTES;

export interface MemorySystemConfig extends MemoryDistillConfig, Omit<MemoryRecallConfig, 'timezone'> {
  longTermEnabled?: boolean;
  learningEnabled?: boolean;
}

function memorySwitch(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new TypeError('记忆开关必须为布尔值');
  return value;
}

export function longTermMode(config: MemorySystemConfig) {
  const enabled = memorySwitch(config.longTermEnabled);
  const learning = memorySwitch(config.learningEnabled);
  return !enabled ? 'off' : learning ? 'full' : 'readonly';
}

const distillIntervalField = {
  type: 'number',
  label: '蒸馏扫描间隔（毫秒）',
  help: '请输入 1000 至 3600000 毫秒之间的整数。',
  default: DEFAULT_DISTILL_INTERVAL_MS,
  requiresRestart: true,
  min: 1000,
  max: 3_600_000,
  integer: true,
} as const;

export const schema: PluginConfigSchema = {
  title: '记忆系统',
  fields: {
    longTermEnabled: {
      type: 'boolean', label: '启用长期记忆', default: true, requiresRestart: true,
      help: '关闭后只保留会话历史、人格与权限，不召回或学习。停用期间的对话不会在重启后补学。',
    },
    learningEnabled: {
      type: 'boolean', label: '允许长期学习与写入', default: true, requiresRestart: true,
      help: '启用长期记忆但关闭学习时，只读已有记忆，不蒸馏、不回填向量、不更新访问热度。',
    },
    distillIntervalMs: distillIntervalField,
  },
};

export function readMemorySystemConfig(config: Record<string, unknown>): MemorySystemConfig {
  const interval = config.distillIntervalMs;
  if (interval !== undefined && (typeof interval !== 'number' || pluginConfigNumberError(distillIntervalField, interval))) {
    throw new TypeError('memory-system.distillIntervalMs 必须是 1000 至 3600000 之间的整数');
  }
  return {
    longTermEnabled: memorySwitch(config.longTermEnabled),
    learningEnabled: memorySwitch(config.learningEnabled),
    distillIntervalMs: interval ?? DEFAULT_DISTILL_INTERVAL_MS,
  };
}

export function installLongTermProvider(ctx: Context, db: Context['storage']['db'], mode: 'full' | 'readonly'): void {
  installMemoryDialogs(ctx, db);
  const context = createLongTermContext(db, ctx.cognitive.privacy, ctx.cognitive.personas);
  const currentMode = () => ctx.fiber.state === 'active' ? mode : 'off' as const;
  const ledger = mode === 'full' ? createCognitiveLedger(db, currentMode) : undefined;
  ctx.provide('longTermMemory', Object.freeze({
    get mode() { return currentMode(); },
    ...(ledger ? { personaLearningWindow: (...args: Parameters<NonNullable<Context['longTermMemory']['personaLearningWindow']>>) => {
      if (currentMode() !== 'full') return;
      return personaLearningWindow(db, ctx.sessionAccess, ...args);
    } } : {}),
    ...(ledger ? { writer: Object.freeze({
      appendClaim: ledger.appendClaim.bind(ledger),
      link: ledger.link.bind(ledger),
      supersede: ledger.supersede.bind(ledger),
      upsertBlock: ledger.coreBlocks.upsert.bind(ledger.coreBlocks),
      addSelfMemory: ledger.personas.addSelfMemory.bind(ledger.personas),
    }) } : {}),
    context(...args: Parameters<typeof context>) {
      ctx.fiber.assertActive();
      return context(...args);
    },
  }));
}

export function apply(ctx: Context, config: MemorySystemConfig = {}): void {
  const mode = longTermMode(config);
  if (mode === 'full' && typeof ctx.storage.ensureSchema === 'function') installLearningHolds(ctx.storage);
  if (mode === 'off') installMemoryDialogs(ctx, ctx.storage.db);
  installMemoryEval(ctx);
  // Expiration is independent of permission to collect new samples.
  installQualityRetention(ctx);
  if (mode === 'full') installMemoryCost(ctx);
  if (mode !== 'off') {
    installLongTermProvider(ctx, ctx.storage.db, mode);
    installMemoryCommands(ctx, mode);
    installMemoryRecall(ctx, config, mode === 'full');
  }
  if (mode === 'full') installMemoryDistill(ctx, config);
  else ctx.effect(() => startAccessLifecycle({ db: ctx.storage.db, expiryOnly: true, log: pluginLogger(ctx, name) }).stop);
  void ctx.inject(['webui'], (child) => registerMemoryStudio(child));
}
