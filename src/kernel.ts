import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Context,
  pluginLogger,
  type PlatformManager,
  type SchemaField,
  type StorageService,
} from './contracts.ts';
import { isSchemaFieldValueValid } from './plugin-kit.ts';
import * as onebotAdapterPlugin from './plugins/adapter-onebot/index.ts';
import * as telegramAdapterPlugin from './plugins/adapter-telegram/index.ts';
import * as approvalPlugin from './plugins/approval/index.ts';
import * as chatConfigPlugin from './plugins/chat-config/index.ts';
import * as authPlugin from './plugins/auth.ts';
import * as embedBuiltinPlugin from './plugins/embed-builtin.ts';
import * as governancePlugin from './plugins/governance/index.ts';
import * as jobsPlugin from './plugins/jobs/index.ts';
import * as lifecyclePlugin from './plugins/lifecycle.ts';
import * as loggingPlugin from './plugins/logging/index.ts';
import * as llmRouterPlugin from './plugins/llm-router.ts';
import * as pipelinePlugin from './engine/pipeline.ts';
import * as storageSqlitePlugin from './plugins/storage-sqlite/index.ts';
import * as webuiPlugin from './plugins/webui/index.ts';
import { createCognitiveLedger } from './ledger/service.ts';
import { initLedgerSchema } from './ledger/schema.ts';
import { createWorkingMemoryAssembler } from './ledger/working-memory.ts';
import { createRecallService } from './ledger/recall.ts';
import { createDistiller } from './ledger/distiller.ts';
import { ensureVectorIndex } from './ledger/indexes.ts';
import { startEmbeddingBackfill, type EmbeddingBackfill } from './ledger/embedding-backfill.ts';
import { createPlatformManager } from './runtime/platform-manager.ts';
import { createMediaVault } from './runtime/media-vault.ts';
import {
  createAsrEnricher,
  createInboundEnricher,
  createVisionEnricher,
  type InboundEnricherOptions,
} from './runtime/media-ingest.ts';
import { createExplicitStateGraph } from './engine/graph.ts';
import { createActorScheduler } from './engine/actor.ts';
import { createEffectDispatcher } from './engine/effects.ts';
import { createBuiltinToolRegistry } from './engine/builtin-tools.ts';
import { createProactiveFeedback } from './engine/proactive/feedback.ts';
import { createProactiveScheduler } from './engine/proactive/scheduler.ts';
import { createTurnRunner } from './engine/turn-runner.ts';
import { DEFAULT_PERSONA_BODY, DEFAULT_PERSONA_ID, DEFAULT_PERSONA_NAME } from './engine/persona-resolve.ts';
import { createIngress } from './engine/ingress.ts';
import { createProactiveReplyGenerator } from './engine/proactive/reply.ts';
import { startBackgroundJobs, type BackgroundJobs } from './runtime/background-jobs.ts';
import { createLocalSandbox } from './runtime/local-sandbox.ts';
import { registerPersonaSlash } from './engine/persona-command.ts';
import { registerMemoryCommand } from './engine/memory-command.ts';
import { registerMemeCommand } from './engine/meme-command.ts';
import { readSystemSettings } from './plugins/webui/system-settings.ts';
import type { CorePluginMeta, PluginManagerServiceImpl } from './plugins/webui/plugin-manager.ts';

// Studio HTTP handlers are mounted by webui; import for the v2 architecture contract.
import type {} from './studio/http.ts';

export interface KernelOptions {
  rootDir?: string;
  safeMode?: boolean;
  loadUserPlugins?: boolean;
  registerSignalHandlers?: boolean;
  webuiListen?: boolean;
  webuiPort?: number;
  webuiPassword?: string;
  webuiAuthDisabled?: boolean;
  /** 入站语音上限（字节）；缺省 15MB，同时约束 PlatformManager 与 MediaVault 富化。 */
  maxInboundAudioBytes?: number;
  onWebuiListening?: (port: number) => void;
}

interface SavedPluginConfigEntry { enabled?: boolean; config?: Record<string, unknown> }
const RESERVED_CORE_CONFIG_KEYS = new Set([
  'dataDir', 'rootDir', 'fetchImpl', 'exitFn', 'adminsPath', 'safeMode', 'registerSignalHandlers',
  'listen', 'password', 'authDisabled', 'corePlugins', 'onListening', 'imageResizer', 'workerPath',
  '__rootDir', '__dataDir',
]);

function sanitizeSavedCoreConfig(raw: Record<string, unknown> | undefined, schema?: { fields: Record<string, SchemaField> }): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = schema?.fields ? new Set(Object.keys(schema.fields)) : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_CORE_CONFIG_KEYS.has(key)) continue;
    if (allowed && !allowed.has(key)) continue;
    const field = schema?.fields[key];
    if (field && !isSchemaFieldValueValid(field, value)) continue;
    out[key] = value;
  }
  return out;
}

function readPluginConfigs(dataDir: string): Record<string, SavedPluginConfigEntry> {
  try {
    const file = path.join(dataDir, 'plugin-configs.json');
    if (!fs.existsSync(file)) return {};
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedPluginConfigEntry>) : {};
  } catch { return {}; }
}

/**
 * v2 回合链开关：v2.1.11 起 v1 `pipeline.dispatch` 已删除，入站恒走 v2 主链；
 * 显式 `KENSHIO_V2_TURN=0` 仍保留为「关闭主动任务」的运维开关（不再回滚执行器）。
 */
export function v2TurnEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.KENSHIO_V2_TURN ?? '1').trim() !== '0';
}

function pttTextOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ['text', 'ptt_text'] as const) {
    const text = record[key];
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  for (const key of ['data', 'result'] as const) {
    const text = pttTextOf(record[key]);
    if (text) return text;
  }
  return undefined;
}

function createPttTextFetcher(platform: PlatformManager): NonNullable<InboundEnricherOptions['fetchPttText']> {
  return async ({ impulse, signal }) => {
    if (!impulse.adapterId || !impulse.messageId) return undefined;
    const result = await platform.callRawAction(
      impulse.adapterId,
      'fetch_ptt_text',
      { message_id: /^-?\d+$/.test(impulse.messageId) ? Number(impulse.messageId) : impulse.messageId },
      { timeoutMs: 3000, signal },
    );
    return pttTextOf(result);
  };
}

/** 把内置常驻工具桥接进插件工具表：统一走 registry 的权限/审批/超时链。 */
function registerBuiltinTools(ctx: Context, tools: ReturnType<typeof createBuiltinToolRegistry>): void {
  for (const spec of tools.tools) {
    ctx.pipeline.registerTool({
      ...spec,
      async execute(args, call) {
        const outcome = await tools.execute(
          spec.name,
          (args ?? {}) as Record<string, unknown>,
          { ...(call.event ? { event: call.event } : {}), signal: call.signal },
        );
        if (!outcome.ok) throw new Error(outcome.reason ?? '工具执行失败');
        return outcome.content ?? '';
      },
    });
  }
}

export async function createKernel(options: KernelOptions = {}): Promise<Context> {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const rootDir = options.rootDir ?? process.env.KENSHIO_ROOT_DIR ?? defaultRoot;
  const dataDir = path.join(rootDir, 'data');
  const safeMode = options.safeMode ?? process.env.KENSHIO_SAFE_MODE === '1';
  const loadUserPlugins = options.loadUserPlugins ?? !safeMode;
  const v2Turn = v2TurnEnabled();
  const saved = readPluginConfigs(dataDir);
  const initialPipelineConfig = pipelinePlugin.buildRuntimeConfig(
    sanitizeSavedCoreConfig(saved.pipeline?.config, pipelinePlugin.schema),
  );
  const ctx = new Context();
  if (process.platform === 'linux' && process.env.KENSHIO_LOCAL_SANDBOX === '1') {
    ctx.provide('localSandbox', createLocalSandbox(path.join(dataDir, 'workspaces')));
  }
  const coreMetas: CorePluginMeta[] = [
    {
      name: pipelinePlugin.name,
      schema: pipelinePlugin.schema,
      hotReload: (config) => { ctx.get('pipeline')?.updateConfig?.(config); },
    },
    { name: approvalPlugin.name, schema: approvalPlugin.schema },
    { name: chatConfigPlugin.name },
    { name: loggingPlugin.name, schema: loggingPlugin.schema },
    { name: jobsPlugin.name, schema: jobsPlugin.schema },
    { name: llmRouterPlugin.name, schema: llmRouterPlugin.schema },
    { name: embedBuiltinPlugin.name, schema: embedBuiltinPlugin.schema },
    { name: storageSqlitePlugin.name, schema: storageSqlitePlugin.schema },
    { name: governancePlugin.name, schema: governancePlugin.schema },
    { name: onebotAdapterPlugin.name, schema: onebotAdapterPlugin.schema },
    { name: telegramAdapterPlugin.name, schema: telegramAdapterPlugin.schema },
    { name: webuiPlugin.name, schema: webuiPlugin.schema },
  ];
  await ctx.plugin(lifecyclePlugin, { dataDir, safeMode, registerSignalHandlers: options.registerSignalHandlers ?? true });
  await ctx.plugin(loggingPlugin, { ...sanitizeSavedCoreConfig(saved.logging?.config, loggingPlugin.schema), dataDir });
  const kernelLog = pluginLogger(ctx, 'kernel');
  await ctx.plugin(approvalPlugin, { ...sanitizeSavedCoreConfig(saved.approval?.config, approvalPlugin.schema) });
  await ctx.plugin(authPlugin, { adminsPath: path.join(dataDir, 'admins.json') });

  await ctx.plugin(storageSqlitePlugin, { ...sanitizeSavedCoreConfig(saved['storage-sqlite']?.config, storageSqlitePlugin.schema), dataDir });
  const storage = ctx.get('storage') as StorageService;
  const db = storage.db;
  initLedgerSchema(db);

  await ctx.plugin(llmRouterPlugin, { ...sanitizeSavedCoreConfig(saved['llm-router']?.config, llmRouterPlugin.schema), dataDir });
  await ctx.plugin(embedBuiltinPlugin, { ...sanitizeSavedCoreConfig(saved['embed-builtin']?.config, embedBuiltinPlugin.schema), dataDir });

  const llm = ctx.get('llm');

  const cognitive = createCognitiveLedger(db);
  if (!cognitive.personas.getDefault()) {
    cognitive.personas.create({ id: DEFAULT_PERSONA_ID, name: DEFAULT_PERSONA_NAME, body: DEFAULT_PERSONA_BODY });
  }
  ctx.provide('cognitive', cognitive);
  const platformLog = pluginLogger(ctx, 'platform');
  const platform = createPlatformManager({
    db,
    log: { warn: (message, error) => platformLog.warn(message, error) },
    ...(options.maxInboundAudioBytes ? { maxInboundAudioBytes: options.maxInboundAudioBytes } : {}),
  });
  ctx.provide('platform', platform);
  const media = createMediaVault({
    db,
    dataDir,
    privacy: cognitive.privacy,
    // 查询侧：用 text 模态编码检索词（与同维图文向量处于同一向量空间）；未配置模型时返回 null 降级纯 FTS。
    embedder: async (text: string) => {
      const llmService = ctx.get('llm');
      if (!llmService) return null;
      try {
        const out = await llmService.embed({ texts: [text], kind: 'query', modality: 'text' });
        return out.vectors[0] ?? null;
      } catch {
        return null;
      }
    },
    // 入库侧：当 embed_text 与 embed_vision 同维（如 EmbeddingGemma 2）时走图片 + 配文混合向量入库；
    // 未配置或维度不一致时自动回退文本向量（kind: 'document'），避免污染 vec_media 维度。
    documentEmbedder: async (input) => {
      const llmService = ctx.get('llm');
      if (!llmService) return null;
      const textProfile = llmService.embedProfile?.('text');
      const visionProfile = llmService.embedProfile?.('vision');
      const compat = llmRouterPlugin.checkMultimodalEmbedCompatibility(textProfile, visionProfile);
      if (input.kind === 'image' && compat.compatible) {
        try {
          const combined = llmRouterPlugin.formatMultimodalEmbedInput({
            imagePath: input.blobPath,
            text: input.text,
          });
          if (combined) {
            const out = await llmService.embed({ texts: [combined], kind: 'document', modality: 'vision' });
            if (out.vectors[0]) return out.vectors[0];
          }
        } catch {
          // 视觉向量失败时无缝降级到文本向量
        }
      }
      const trimmed = input.text.trim();
      if (!trimmed) return null;
      try {
        const out = await llmService.embed({ texts: [trimmed], kind: 'document', modality: 'text' });
        return out.vectors[0] ?? null;
      } catch {
        return null;
      }
    },
  });
  ctx.provide('media', media);
  // 富化器必须在 llm 就绪后注册；没有模型时 media.enrich 会抛错，由入站富化降级吞掉，
  // 绝不阻断主链（也不会把空转写写进 enriched_text）。
  media.registerEnricher('vision', createVisionEnricher(() => ctx.get('llm')));
  // ASR 与 vision 对齐：真实 llm 就绪后可用；未配置 roles.asr 时由 transcribe 抛可区分错误并降级。
  media.registerEnricher(
    'asr',
    createAsrEnricher(
      () => ctx.get('llm'),
      options.maxInboundAudioBytes ? { maxBytes: options.maxInboundAudioBytes } : {},
    ),
  );
  const systemSettings = readSystemSettings(dataDir);
  const workingMemory = createWorkingMemoryAssembler(db, {
    timezone: () => readSystemSettings(dataDir).timezone,
  });
  const recallLog = pluginLogger(ctx, 'recall');
  const recall = createRecallService(db, {
    log: { warn: (message, detail) => recallLog.warn(message, detail) },
  });
  ctx.provide('workingMemory', workingMemory);
  ctx.provide('recall', recall);
  const distiller = llm ? createDistiller({ db, llm }) : undefined;
  if (distiller) ctx.provide('distiller', distiller);
  const graph = createExplicitStateGraph();
  ctx.provide('graph', graph);

  const actor = createActorScheduler({
    debounceMs: () => ctx.get('pipeline')?.getConfig?.().debounceMs ?? initialPipelineConfig.debounceMs,
  });
  ctx.provide('actor', actor);
  const effects = createEffectDispatcher({ db, platform, personas: cognitive.personas });
  await ctx.plugin(jobsPlugin, { ...sanitizeSavedCoreConfig(saved.jobs?.config, jobsPlugin.schema), effects });
  const tools = createBuiltinToolRegistry({
    db,
    privacy: cognitive.privacy,
    personas: cognitive.personas,
    recall,
    media,
    platform,
    auth: ctx.get('auth'),
    approval: ctx.get('approval'),
  });
  const feedback = createProactiveFeedback({ db });
  const proactive = createProactiveScheduler({
    db, actor, effects, feedback,
    personas: cognitive.personas,
    privacy: cognitive.privacy,
    recall,
    media,
    platform,
    // 系统时区作为 proactive_config 未显式设置 timezone 时的兜底（安静时段判定）。
    config: { enabled: false, allowedScopes: [], timezone: systemSettings.timezone },
    // 真实主动生成器：复用同一套人格 + 4 段工作记忆；无模型时调度器按失败重试，绝不发空消息。
    ...(llm
      ? {
          generateReply: createProactiveReplyGenerator({
            personas: cognitive.personas,
            workingMemory,
            recall,
            llm,
            residentTools: () => (ctx.get('pipeline')?.listTools() ?? [])
              .filter((tool) =>
                tool.spec.slashOnly !== true &&
                tool.policy?.enabled !== false &&
                (tool.policy?.resident ?? tool.spec.resident ?? false) === true)
              .map((tool) => ({ ...tool.spec, name: tool.name, resident: true })),
          }),
          llm,
        }
      : {}),
  });
  ctx.provide('proactive', proactive);

  await ctx.plugin(pipelinePlugin, initialPipelineConfig);
  registerBuiltinTools(ctx, tools);
  registerPersonaSlash(ctx, cognitive.personas);
  registerMemoryCommand(ctx);
  registerMemeCommand(ctx, { dataDir });
  await ctx.plugin(governancePlugin, { ...sanitizeSavedCoreConfig(saved.governance?.config, governancePlugin.schema), dataDir });

  // ---- v2 主链：ingress → platform.ingest → onInbound → TurnRunner(8 节点) → effects → deliver ----
  const turnLog = pluginLogger(ctx, 'turn');
  const mediaIngestLog = pluginLogger(ctx, 'media-ingest');
  const runner = createTurnRunner({
    ctx,
    db,
    graph,
    actor,
    effects,
    platform,
    pipeline: ctx.pipeline,
    workingMemory,
    recall,
    personas: cognitive.personas,
    privacy: cognitive.privacy,
    governance: ctx.get('governance'),
    feedback,
    ...(llm ? { llm } : {}),
    media,
    enricher: createInboundEnricher({
      media,
      ...(options.maxInboundAudioBytes ? { maxAudioBytes: options.maxInboundAudioBytes } : {}),
      fetchPttText: createPttTextFetcher(platform),
      log: { warn: (message, error) => mediaIngestLog.warn(message, error) },
    }),
    log: { info: (message) => turnLog.info(message), warn: (message, error) => turnLog.warn(message, error) },
    config: initialPipelineConfig,
    getConfig: () => ctx.pipeline.getConfig?.() ?? initialPipelineConfig,
  });
  const ingressLog = pluginLogger(ctx, 'ingress');
  const ingress = createIngress({
    ctx,
    platform,
    pipeline: ctx.pipeline,
    runner,
    log: { info: (message) => ingressLog.info(message), warn: (message, error) => ingressLog.warn(message, error) },
  });
  ctx.provide('ingress', ingress);
  platform.onInbound((message) => ingress.deliver(message));
  platform.onNotice((notice) => {
    const { revoked } = cognitive.privacy.handleNotice(notice);
    if (revoked > 0) kernelLog.info(`[privacy] group_decrease 已收权 ${revoked} 条成员别名`);
  });

  // ---- 后台定时四件套（主动跟进 + 接话率扫描 / 蒸馏 / 媒体 GC）----
  // 主动跟进只在 v2 主链开启时运行；蒸馏与 GC 与主链解耦，始终可用。
  const backgroundLog = pluginLogger(ctx, 'background-jobs');
  const background: BackgroundJobs = startBackgroundJobs({
    db,
    proactive,
    feedback,
    ...(distiller ? { distiller } : {}),
    media,
    dataDir,
    cacheMaxMb: () => readSystemSettings(dataDir).cacheMaxMb,
    enableProactive: v2Turn,
    log: { info: (message) => backgroundLog.info(message), warn: (message, error) => backgroundLog.warn(message, error) },
  });

  // ---- 向量索引：启动时建表，异步回填历史原子（in-flight 互斥，失败不阻断） ----
  let backfill: EmbeddingBackfill | undefined;
  try {
    const profile = ctx.get('llm')?.embedProfile?.('text');
    if (profile) {
      const status = ensureVectorIndex({
        db,
        dimension: profile.hotDim,
        // 热/冷 vec0 表统一 float32（与回填/查询/恢复的字节序一致）；
        // `coldType` 只描述离线归档的压缩类型，绝不能再驱动在线向量表列类型。
        type: 'float',
        modelId: profile.modelUid ?? '',
      });
      if (!status.available) kernelLog.warn(`向量索引降级：${status.reason ?? 'unknown'}`);
      else if (llm) {
        const embedBackfillLog = pluginLogger(ctx, 'embed-backfill');
        backfill = startEmbeddingBackfill({
          db,
          embed: async (texts) => (await llm.embed({ texts, kind: 'document' })).vectors,
          log: {
            warn: (message, error) => embedBackfillLog.warn(message, error),
            info: (message) => embedBackfillLog.info(message),
          },
        });
      }
    }
  } catch (err) {
    kernelLog.warn('初始化向量索引失败（已降级，召回回退 FTS/图谱）', err);
  }
  if (backfill) ctx.provide('embeddingBackfill', backfill);

  await ctx.plugin(onebotAdapterPlugin, { ...sanitizeSavedCoreConfig(saved['adapter-onebot']?.config, onebotAdapterPlugin.schema) });
  await ctx.plugin(telegramAdapterPlugin, { ...sanitizeSavedCoreConfig(saved['adapter-telegram']?.config, telegramAdapterPlugin.schema), dataDir });
  await ctx.plugin(webuiPlugin, {
    ...sanitizeSavedCoreConfig(saved.webui?.config, webuiPlugin.schema),
    rootDir, dataDir,
    listen: options.webuiListen ?? true,
    ...(options.webuiPort !== undefined ? { port: options.webuiPort } : {}),
    ...(options.webuiPassword !== undefined ? { password: options.webuiPassword } : {}),
    ...(options.webuiAuthDisabled !== undefined ? { authDisabled: options.webuiAuthDisabled } : {}),
    corePlugins: coreMetas,
    onListening: options.onWebuiListening,
  });

  if (loadUserPlugins) {
    const pm = ctx.get('pluginManager') as PluginManagerServiceImpl | undefined;
    if (pm) await pm.loadAllUserPlugins();
  } else {
    kernelLog.warn('KENSHIO_SAFE_MODE=1 active: skipped loading plugins/*');
  }
  await ctx.plugin(chatConfigPlugin, { proactiveDefaults: { timezone: systemSettings.timezone } });

  if (!v2Turn) {
    kernelLog.warn('KENSHIO_V2_TURN=0 ignored: v1 pipeline.dispatch was removed in 2.1.11; inbound always uses the v2 turn chain (proactive jobs stay disabled)');
  }
  ctx.on('bot/before-shutdown', async () => {
    background.stop();
    backfill?.stop();
    await runner.shutdown();
  });
  ctx.effect(() => () => {
    background.stop();
    backfill?.stop();
  });
  return ctx;
}

function resolveEntryRealPath(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

export function isKernelEntryPoint(argv1: string | undefined, moduleUrl: string | undefined): boolean {
  if (!argv1 || !moduleUrl) return false;
  const modulePath = String(moduleUrl).startsWith('file:') ? fileURLToPath(moduleUrl) : String(moduleUrl);
  return resolveEntryRealPath(argv1) === resolveEntryRealPath(modulePath);
}

if (isKernelEntryPoint(process.argv[1], import.meta.url)) {
  createKernel()
    .then(async (ctx) => {
      const log = pluginLogger(ctx, 'kernel');
      log.info(`Kenshio started (safeMode=${ctx.lifecycle.safeMode})`);
      if (process.env.KENSHIO_SMOKE_EXIT === '1') {
        const pm = ctx.get('pluginManager') as { listDetailed?: () => Array<{ id: string; isCore?: boolean; status?: string }> } | undefined;
        if (pm?.listDetailed) {
          const userPlugins = pm.listDetailed().filter((item) => item.isCore !== true);
          const failed = userPlugins.filter((item) => item.status === 'failed');
          if (failed.length > 0) throw new Error(`${failed.length} user plugin(s) failed to load: ${failed.map((item) => item.id).join(',')}`);
          console.log(`[kernel-smoke] ${JSON.stringify({ plugins: userPlugins.map((item) => ({ id: item.id, status: item.status })) })}`);
        }
        await ctx.root.fiber.dispose();
      }
    })
    .catch((err) => {
      console.error('[kernel] fatal startup error:', err);
      process.exit(1);
    });
}
