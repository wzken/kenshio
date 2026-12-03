import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  isIpLiteral,
  isPrivateAddress,
  pluginLogger,
  resolveHostAddresses,
  type PipelineRequest,
  type PluginConfigSchema,
  type ReplyContent,
  type UnifiedMessageEvent,
  type WebuiRequest,
  type WebuiResponse,
} from '#kenshio/sdk';

export const name = 'ext-tts';
export const inject: string[] = ['webui', 'pipeline'];

export const schema: PluginConfigSchema = {
  title: '出站语音合成',
  fields: {
    enabled: { type: 'boolean', label: '启用出站 TTS', default: false },
    mode: {
      type: 'select',
      label: '触发模式',
      options: ['tool', 'auto'],
      labels: ['按需语音（工具）', '自动语音（概率）'],
      default: 'tool',
      legacyDefault: 'auto',
    },
    provider: {
      type: 'select',
      label: '服务协议',
      options: ['openai_compatible', 'edge_http'],
      labels: ['OpenAI 兼容 /audio/speech', 'Edge HTTP 网关 /tts'],
      default: 'openai_compatible',
    },
    baseUrl: { type: 'string', label: '服务 Base URL（必填才生效）', default: '' },
    allowPrivateEndpoint: { type: 'boolean', label: '允许私网/回环 TTS 端点（仅受信部署开启）', default: false },
    apiKey: { type: 'string', label: 'API Key', default: '', secret: true },
    model: { type: 'string', label: '模型', default: 'tts-1' },
    voice: { type: 'string', label: '音色 / 语音克隆参考音色 ID', default: 'alloy' },
    format: {
      type: 'select',
      label: '音频格式',
      options: ['mp3', 'wav', 'opus'],
      default: 'mp3',
    },
    dualOutput: { type: 'boolean', label: '同时发送文本与语音', default: true },
    triggerProbability: {
      type: 'number',
      label: '自动模式触发概率（0..1，1 表示 100%）',
      default: 1,
      slider: { min: 0, max: 1, step: 0.05 },
    },
    maxChars: {
      type: 'number',
      label: '单条语音最大字数',
      default: 300,
      slider: { min: 20, max: 2000, step: 10 },
    },
    filterMarkdown: { type: 'boolean', label: '合成前清理 Markdown / URL', default: true },
    timeoutMs: {
      type: 'number',
      label: '合成超时 (ms)',
      default: 15000,
      slider: { min: 3000, max: 60000, step: 1000 },
    },
  },
};

type TtsProvider = 'openai_compatible' | 'edge_http';
type TtsFormat = 'mp3' | 'wav' | 'opus';

export interface TtsConfig {
  enabled: boolean;
  mode: 'tool' | 'auto';
  provider: TtsProvider;
  baseUrl: string;
  allowPrivateEndpoint: boolean;
  apiKey: string;
  model: string;
  voice: string;
  format: TtsFormat;
  dualOutput: boolean;
  triggerProbability: number;
  maxChars: number;
  filterMarkdown: boolean;
  timeoutMs: number;
}

const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_CACHE_AGE_MS = 60 * 60_000;
const CACHE_SWEEP_MS = 15 * 60_000;
const AUDIO_MIME: Record<TtsFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
};

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

export function normalizeTtsConfig(raw: Record<string, unknown> = {}): TtsConfig {
  const provider: TtsProvider = raw.provider === 'edge_http' ? 'edge_http' : 'openai_compatible';
  const format: TtsFormat = raw.format === 'wav' || raw.format === 'opus' ? raw.format : 'mp3';
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'tool' ? 'tool' : 'auto',
    provider,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '',
    allowPrivateEndpoint: raw.allowPrivateEndpoint === true,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim().slice(0, 160) : 'tts-1',
    voice: typeof raw.voice === 'string' && raw.voice.trim() ? raw.voice.trim().slice(0, 160) : 'alloy',
    format,
    dualOutput: raw.dualOutput !== false,
    triggerProbability: clampNumber(raw.triggerProbability, 0, 1, 1),
    maxChars: Math.floor(clampNumber(raw.maxChars, 20, 2000, 300)),
    filterMarkdown: raw.filterMarkdown !== false,
    timeoutMs: Math.floor(clampNumber(raw.timeoutMs, 3000, 60_000, 15_000)),
  };
}

/** 清理 Markdown、代码块和 URL；纯代码块会返回空串，由调用方直接跳过合成。 */
export function cleanTtsText(raw: string, filterMarkdown = true): string {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  if (filterMarkdown) {
    if (/^```[\s\S]*```$/.test(text)) return '';
    text = text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/[^\s)]+/gi, ' ')
      .replace(/^[ \t]*(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return text;
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return !host || host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host);
}

/** 所有 TTS 出站都先过统一 net-guard；重定向在 fetch 层直接拒绝。 */
export async function validateTtsEndpoint(rawUrl: string, allowPrivateEndpoint: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('TTS baseUrl 不是合法 URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new Error('TTS baseUrl 必须是无凭据的 http(s) URL');
  }
  // baseUrl 只承载服务根地址；查询串/片段不参与拼接，避免把密钥带进请求 URL 或截断路径。
  url.search = '';
  url.hash = '';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!allowPrivateEndpoint) {
    if (isPrivateHostname(host)) throw new Error('TTS 端点不能指向 localhost 或内网域名');
    if (isIpLiteral(host)) {
      if (isPrivateAddress(host)) throw new Error('TTS 端点不能指向私网/回环地址');
    } else {
      const addresses = await resolveHostAddresses(host);
      if (!addresses.length || addresses.some((address) => !isIpLiteral(address) || isPrivateAddress(address))) {
        throw new Error('TTS 端点 DNS 解析结果包含私网/回环地址');
      }
    }
  }
  return url;
}

export function ttsEndpointOf(config: TtsConfig, baseUrl: URL): string {
  const base = baseUrl.toString().replace(/\/+$/, '');
  const suffix = config.provider === 'openai_compatible' ? '/audio/speech' : '/tts';
  return base.endsWith(suffix) ? base : `${base}${suffix}`;
}

function responseMime(format: TtsFormat): string {
  return AUDIO_MIME[format];
}

async function readAudioBounded(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
    throw new Error(`TTS 音频超过 ${MAX_AUDIO_BYTES} bytes 上限`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_AUDIO_BYTES) throw new Error(`TTS 音频超过 ${MAX_AUDIO_BYTES} bytes 上限`);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > MAX_AUDIO_BYTES) {
        await reader.cancel(new Error('TTS audio too large')).catch(() => {});
        throw new Error(`TTS 音频超过 ${MAX_AUDIO_BYTES} bytes 上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function redactTtsError(error: unknown, apiKey: string): string {
  let text = error instanceof Error ? error.message : String(error);
  if (apiKey) text = text.split(apiKey).join('[REDACTED]');
  return text
    .replace(
      /("(?:api[_-]?key|apikey|access[_-]?token|token|password|passwd|secret|authorization)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"[REDACTED]"',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /(\b(?:api[_-]?key|apikey|access[_-]?token|token|password|passwd|secret|authorization)\b\s*[:=]\s*)(["']?)[^\s"',;&}]+\2/gi,
      '$1$2[REDACTED]$2',
    )
    .replace(/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{4,}\b/g, 'sk-[REDACTED]')
    .replace(/([?&](?:token|access_token|api_key|key|secret)=)[^&#\s]+/gi, '$1[REDACTED]')
    .slice(0, 800);
}

function ensureCacheDir(dataDir: string): string {
  const root = path.join(path.resolve(dataDir), 'cache', 'ext-tts');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const realData = fs.realpathSync(path.resolve(dataDir));
  const realRoot = fs.realpathSync(root);
  const relative = path.relative(realData, realRoot);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('TTS 缓存目录越出 dataDir');
  const stat = fs.lstatSync(realRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('TTS 缓存路径不是安全目录');
  return realRoot;
}

function cleanupCache(dataDir: string): void {
  try {
    const root = ensureCacheDir(dataDir);
    const cutoff = Date.now() - MAX_CACHE_AGE_MS;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(root, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.mtimeMs >= cutoff) continue;
      fs.unlinkSync(full);
    }
  } catch {
    // 缓存清理是旁路，失败不影响合成与回复。
  }
}

function writeAudioCache(dataDir: string, bytes: Uint8Array, format: TtsFormat): string {
  const root = ensureCacheDir(dataDir);
  const filePath = path.join(root, `${crypto.randomUUID()}.${format}`);
  fs.writeFileSync(filePath, bytes, { mode: 0o600, flag: 'wx' });
  return filePath;
}

function replyBase(reply: ReplyContent): Exclude<ReplyContent, string> {
  return typeof reply === 'string' ? { text: reply } : reply;
}

function shouldSkipReply(reply: ReplyContent, event: UnifiedMessageEvent): boolean {
  if (event.synthetic === true) return true;
  if (typeof reply === 'string') return false;
  return Boolean(reply.records?.length || reply.forwardNodes?.length);
}

function textOfReply(reply: ReplyContent): string {
  return typeof reply === 'string' ? reply : String(reply.text ?? '');
}

function sendJson(res: WebuiResponse | undefined, status: number, payload: unknown): unknown {
  if (res?.writeHead) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end?.(JSON.stringify(payload));
    return undefined;
  }
  return { ...((payload && typeof payload === 'object') ? payload : {}), status };
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const cfg = normalizeTtsConfig(config);
  const log = pluginLogger(ctx, name);
  const dataDir = typeof config.__dataDir === 'string'
    ? path.resolve(config.__dataDir)
    : (ctx.get('storage')?.dataDir ?? path.resolve('data'));
  const configured = cfg.enabled && Boolean(cfg.baseUrl);

  cleanupCache(dataDir);
  const sweepTimer = setInterval(() => cleanupCache(dataDir), CACHE_SWEEP_MS);
  sweepTimer.unref?.();
  ctx.effect(() => () => clearInterval(sweepTimer));

  const synthesize = async (
    text: string,
    overrides?: { voice?: string; model?: string; format?: TtsFormat },
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> => {
    if (!configured) throw new Error('TTS 未启用或未配置 baseUrl');
    signal?.throwIfAborted();
    const baseUrl = await validateTtsEndpoint(cfg.baseUrl, cfg.allowPrivateEndpoint);
    signal?.throwIfAborted();
    const voice = overrides?.voice?.trim() ? overrides.voice.trim().slice(0, 160) : cfg.voice;
    const model = overrides?.model?.trim() ? overrides.model.trim().slice(0, 160) : cfg.model;
    const format: TtsFormat = overrides?.format === 'wav' || overrides?.format === 'opus' || overrides?.format === 'mp3'
      ? overrides.format
      : cfg.format;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`TTS 合成超时（${cfg.timeoutMs}ms）`)), cfg.timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: responseMime(format),
      };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const body = cfg.provider === 'openai_compatible'
        ? { model, input: text, voice, response_format: format }
        : { text, voice, format };
      const response = await fetch(ttsEndpointOf(cfg, baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`TTS 服务返回 HTTP ${response.status}`);
      const bytes = await readAudioBounded(response);
      if (!bytes.byteLength) throw new Error('TTS 服务返回了空音频');
      return { bytes, mimeType: responseMime(format) };
    } finally {
      clearTimeout(timer);
    }
  };

  if (configured && cfg.mode === 'tool') {
    const disposeTool = ctx.pipeline.registerTool({
      name: 'tts_speak',
      description: '当用户希望听到语音时，将给定文本合成为一条语音消息发送到当前会话。可以使用配置中的默认音色或指定音色 ID。语音会随本轮回复自动发送。',
      resident: false,
      triggers: ['发语音', '读给我听', '用语音回复', '语音', '朗读', '念给我', '读给我', '用声音', 'tts', 'read aloud', 'voice message', 'say it aloud', 'speak'],
      timeoutMs: cfg.timeoutMs,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要朗读的文本。', maxLength: cfg.maxChars },
          voice: { type: 'string', description: '可选音色 ID。留空时使用已配置的默认音色。', maxLength: 160 },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async execute(args, { signal }) {
        const text = cleanTtsText(typeof args?.text === 'string' ? args.text : '', cfg.filterMarkdown);
        if (!text) throw new Error('text 不能为空或仅包含代码块/Markdown');
        if (text.length > cfg.maxChars) throw new Error(`text 超过 maxChars（${cfg.maxChars}）`);
        const voice = typeof args.voice === 'string' ? args.voice : undefined;
        try {
          const audio = await synthesize(text, { voice }, signal);
          signal.throwIfAborted();
          return {
            ...(cfg.dualOutput ? { text } : {}),
            records: [writeAudioCache(dataDir, audio.bytes, cfg.format)],
          };
        } catch (error) {
          throw new Error(`TTS 合成失败：${redactTtsError(error, cfg.apiKey)}`);
        }
      },
    });
    ctx.effect(() => disposeTool);
  }

  ctx.on('bot/after-llm', async (req: PipelineRequest, reply: ReplyContent) => {
    if (!configured || cfg.mode !== 'auto' || shouldSkipReply(reply, req.event)) return undefined;
    if (cfg.triggerProbability <= 0 || Math.random() >= cfg.triggerProbability) return undefined;
    const text = cleanTtsText(textOfReply(reply), cfg.filterMarkdown);
    if (!text || text.length > cfg.maxChars) return undefined;
    try {
      const audio = await synthesize(text);
      const filePath = writeAudioCache(dataDir, audio.bytes, cfg.format);
      const base = replyBase(reply);
      return {
        ...base,
        ...(!cfg.dualOutput ? { text: '', segments: undefined, segmentDelaysMs: undefined } : {}),
        records: [filePath],
      };
    } catch (error) {
      log.warn(`TTS 合成失败，已原样放行文本：${redactTtsError(error, cfg.apiKey)}`);
      return undefined;
    }
  });

  ctx.webui.registerPage({
    pluginName: name,
    title: '语音合成',
    group: 'extension',
    icon: '🔊',
    view: 'tts',
  });

  ctx.webui.registerRoute(name, 'GET', '/status', () => ({
    enabled: cfg.enabled,
    mode: cfg.mode,
    provider: cfg.provider,
    model: cfg.model,
    voice: cfg.voice,
    format: cfg.format,
    dualOutput: cfg.dualOutput,
    triggerProbability: cfg.triggerProbability,
    maxChars: cfg.maxChars,
    filterMarkdown: cfg.filterMarkdown,
    timeoutMs: cfg.timeoutMs,
    allowPrivateEndpoint: cfg.allowPrivateEndpoint,
    configured,
  }));

  ctx.webui.registerRoute(name, 'POST', '/preview', async (req: WebuiRequest, res?: WebuiResponse) => {
    const text = cleanTtsText(String(req.body?.text ?? ''), cfg.filterMarkdown);
    if (!text) return sendJson(res, 400, { ok: false, error: 'text 不能为空或仅包含代码块/Markdown' });
    if (text.length > cfg.maxChars) {
      return sendJson(res, 400, { ok: false, error: `text 超过 maxChars（${cfg.maxChars}）` });
    }
    const rawVoice = typeof req.body?.voice === 'string' ? req.body.voice.trim() : undefined;
    const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : undefined;
    const rawFormat = req.body?.format === 'wav' || req.body?.format === 'opus' || req.body?.format === 'mp3'
      ? req.body.format
      : undefined;
    try {
      const audio = await synthesize(text, {
        ...(rawVoice ? { voice: rawVoice } : {}),
        ...(rawModel ? { model: rawModel } : {}),
        ...(rawFormat ? { format: rawFormat } : {}),
      });
      return {
        ok: true,
        audioBase64: Buffer.from(audio.bytes).toString('base64'),
        mimeType: audio.mimeType,
      };
    } catch (error) {
      return sendJson(res, 502, {
        ok: false,
        error: redactTtsError(error, cfg.apiKey),
      });
    }
  });
}
