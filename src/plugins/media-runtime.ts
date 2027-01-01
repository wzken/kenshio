import type { Context, PluginConfigSchema } from '../contracts.ts';
import { createMediaVault } from '../runtime/media-vault.ts';
import { installMemeSharing } from '../runtime/meme-sharing.ts';
import { createAsrEnricher, createVisionEnricher } from '../runtime/media-ingest.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemeCommand } from '../engine/meme-command.ts';
import { turnContextHint } from '../engine/contracts.ts';
import { checkMultimodalEmbedCompatibility, formatMultimodalEmbedInput } from './llm-router.ts';

export const name = 'media-runtime';
export const provide = 'media';
export const inject = ['storage', 'sessionAccess', 'platform', 'pipeline', 'auth', 'approval', 'llm'];

const toggle = { type: 'boolean', default: true, requiresRestart: true } as const;
export const schema: PluginConfigSchema = {
  title: '媒体与表情包',
  fields: {
    memeCollectionEnabled: { ...toggle, label: '允许收藏表情包', help: '控制收藏指令、手工与自动入库。关闭后仍可使用已审核的库存。' },
    memeAutoPromoteEnabled: { ...toggle, label: '自动收藏到原会话', help: '识别出的表情包只留在原会话。跨群共享须在媒体详情中逐张确认，私聊图片不可共享。' },
    sendMemeEnabled: { ...toggle, label: '允许聊天工具 send_meme', help: '关闭后不提供发图工具和表情库摘要。' },
    proactiveMemeEnabled: { ...toggle, label: '允许主动表情', help: '仍需在主动配置中为会话开启「允许表情包」。' },
  },
};

export interface MediaRuntimeConfig {
  memeCollectionEnabled?: boolean;
  memeAutoPromoteEnabled?: boolean;
  sendMemeEnabled?: boolean;
  proactiveMemeEnabled?: boolean;
  dataDir: string;
  maxInboundAudioBytes?: number;
}

export function apply(ctx: Context, options: MediaRuntimeConfig): void {
  const db = ctx.storage.db;
  const { privacy, personas } = ctx.sessionAccess;
  const platform = ctx.platform;
  const { dataDir, memeCollectionEnabled = true, memeAutoPromoteEnabled = true,
    sendMemeEnabled = true, proactiveMemeEnabled = true } = options;
  if ([memeCollectionEnabled, memeAutoPromoteEnabled, sendMemeEnabled, proactiveMemeEnabled]
    .some((value) => typeof value !== 'boolean')) throw new TypeError('表情包开关必须为布尔值');
  installMemeSharing(ctx.storage);
  const media = createMediaVault({
    db,
    dataDir,
    memeCollectionEnabled,
    autoIntakeMemes: memeAutoPromoteEnabled,
    proactiveMemeEnabled,
    get indexConversation() { return ctx.sessionAccess.longTermMode === 'full'; },
    privacy,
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
      const compat = checkMultimodalEmbedCompatibility(textProfile, visionProfile);
      if (input.kind === 'image' && compat.compatible) {
        try {
          const combined = formatMultimodalEmbedInput({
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
  ctx.effect(() => media.registerEnricher('vision', createVisionEnricher(() => ctx.get('llm'))));
  // ASR 与 vision 对齐：真实 llm 就绪后可用；未配置 roles.asr 时由 transcribe 抛可区分错误并降级。
  ctx.effect(() => media.registerEnricher(
    'asr',
    createAsrEnricher(
      () => ctx.get('llm'),
      options.maxInboundAudioBytes ? { maxBytes: options.maxInboundAudioBytes } : {},
    ),
  ));
  const tools = createBuiltinToolRegistry({
    db,
    privacy,
    personas,
    toolNames: sendMemeEnabled ? ['read_inbound_file', 'send_meme'] : ['read_inbound_file'],
    media,
    platform,
    auth: ctx.get('auth'),
    approval: ctx.get('approval'),
  });
  registerBuiltinTools(ctx, tools);
  if (sendMemeEnabled) ctx.on(turnContextHint, ({ scopeKey, viewer, selectedTools }) => {
    if (!selectedTools.has('send_meme')) return;
    const { total, topTags } = media.memeDigest({ scopeKey, viewer });
    if (total > 0) return `表情包：当前可用 ${total} 张，常见标签：${topTags.join('、') || '暂无标签'}`;
  });
  if (memeCollectionEnabled) registerMemeCommand(ctx, { dataDir, sendMemeEnabled });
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
