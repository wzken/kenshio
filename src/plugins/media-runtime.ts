import type { Context } from '../contracts.ts';
import { createMediaVault } from '../runtime/media-vault.ts';
import { createAsrEnricher, createVisionEnricher } from '../runtime/media-ingest.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemeCommand } from '../engine/meme-command.ts';
import { checkMultimodalEmbedCompatibility, formatMultimodalEmbedInput } from './llm-router.ts';

export const name = 'media-runtime';
export const provide = 'media';
export const inject = ['storage', 'cognitive', 'platform', 'pipeline', 'auth', 'approval', 'llm'];

export interface MediaRuntimeConfig {
  dataDir: string;
  maxInboundAudioBytes?: number;
}

export function apply(ctx: Context, options: MediaRuntimeConfig): void {
  const db = ctx.storage.db;
  const cognitive = ctx.cognitive;
  const platform = ctx.platform;
  const { dataDir } = options;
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
    privacy: cognitive.privacy,
    personas: cognitive.personas,
    toolNames: ['read_inbound_file', 'send_meme'],
    media,
    platform,
    auth: ctx.get('auth'),
    approval: ctx.get('approval'),
  });
  registerBuiltinTools(ctx, tools);
  registerMemeCommand(ctx, { dataDir });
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

