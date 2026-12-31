import { definePlugin } from '#kenshio/sdk';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  assertPublicHttpUrl,
  fetchPublicHttp,
  parseScopeKey,
  pluginLogger,
  PublicHttpBlockedError,
  scopeHashOf,
  scopeKeyOf,
  snapshotToolEvent,
  writeJsonAtomic,
  type PipelineRequest,
  type PluginConfigSchema,
  type ReplyContent,
  type UnifiedMessageEvent,
  type WebuiRequest,
  type WebuiResponse,
} from '#kenshio/sdk';

export const TTS_PROVIDERS = [
  'openai_compatible', 'edge_http', 'siliconflow', 'gpt_sovits', 'fish_speech', 'custom_clone',
] as const;

export type TtsProvider = typeof TTS_PROVIDERS[number];

export function isTtsProvider(provider: unknown): provider is TtsProvider {
  return TTS_PROVIDERS.some((value) => value === provider);
}

export interface VoiceProfile {
  id: string;
  name: string;
  provider: TtsProvider;
  voiceId: string;
  localAudioFile?: string;
  promptText: string;
  promptLang: string;
  textLang: string;
  createdAt: string;
  note?: string;
  lastPreviewAt?: string;
  remoteAudioRoot?: string;
}

type NewVoice = Omit<VoiceProfile, 'id' | 'createdAt' | 'localAudioFile' | 'lastPreviewAt'>;

const REFERENCE_AUDIO_MIME = {
  wav: ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave'],
  mp3: ['audio/mpeg', 'audio/mp3', 'audio/mpeg3', 'audio/x-mp3', 'audio/x-mpeg-3'],
  ogg: ['audio/ogg', 'application/ogg', 'audio/x-ogg', 'video/ogg'],
  flac: ['audio/flac', 'audio/x-flac'],
  m4a: ['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'video/mp4'],
};

type AudioExtension = keyof typeof REFERENCE_AUDIO_MIME;

export interface ReferenceAudio {
  bytes: Buffer;
  extension: AudioExtension;
  mime: string;
}

export const MAX_REFERENCE_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_REFERENCE_AUDIO_BYTES / 3);
const VOICES_DIR = 'tts-voices';
const INDEX_FILE = 'index.json';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

export class VoiceStoreError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function audioExtension(fileName: unknown): AudioExtension | undefined {
  if (typeof fileName !== 'string' || /[/\\:\r\n\0]/.test(fileName)) return undefined;
  const extension = path.extname(fileName).slice(1).toLowerCase();
  if (Object.hasOwn(REFERENCE_AUDIO_MIME, extension)) return extension as AudioExtension;
}

function audioHasMagic(bytes: Buffer, extension: AudioExtension): boolean {
  const signature = bytes.toString('latin1', 0, 4);
  switch (extension) {
    case 'wav':
      return ['RIFF', 'RF64', 'RIFX'].includes(signature) && bytes.toString('latin1', 8, 12) === 'WAVE';
    case 'flac':
      return signature === 'fLaC';
    case 'ogg':
      return signature === 'OggS' && bytes[4] === 0;
    case 'm4a':
      return bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp'
        && /^(?:M4[ABP] |isom|iso[2-9]|mp4[12]|qt  |dash)$/.test(bytes.toString('latin1', 8, 12));
    case 'mp3': {
      if (signature.startsWith('ID3')) {
        return bytes.length >= 10 && bytes[3] >= 2 && bytes[3] <= 4
          && bytes.subarray(6, 10).every((byte) => byte < 128);
      }
      // MPEG frame sync, a valid MPEG version, layer III, bitrate, and sample rate.
      return bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2
        && (bytes[1] & 0x18) !== 0x08 && (bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 0x0c) !== 0x0c;
    }
  }
}

function audioTooLarge(): VoiceStoreError {
  return new VoiceStoreError(413, '参考音频不能超过 10 MB');
}

export function validateReferenceAudio(bytes: Buffer, fileName: unknown, mime?: unknown): ReferenceAudio {
  if (bytes.length > MAX_REFERENCE_AUDIO_BYTES) throw audioTooLarge();
  const extension = audioExtension(fileName);
  if (!extension) throw new VoiceStoreError(400, '参考音频格式仅支持 WAV、MP3、OGG、FLAC 或 M4A');
  const suppliedMime = typeof mime === 'string' ? mime.split(';', 1)[0].trim().toLowerCase() : mime;
  if (
    suppliedMime !== undefined &&
    suppliedMime !== '' &&
    suppliedMime !== 'application/octet-stream' &&
    !REFERENCE_AUDIO_MIME[extension].some((value) => value === suppliedMime)
  ) {
    throw new VoiceStoreError(400, '参考音频的 MIME 类型与文件扩展名不符');
  }
  if (!audioHasMagic(bytes, extension)) throw new VoiceStoreError(400, '参考音频内容与文件扩展名不符');
  return { bytes, extension, mime: REFERENCE_AUDIO_MIME[extension][0] };
}

export function decodeReferenceAudio(base64: unknown, fileName: unknown, mime?: unknown): ReferenceAudio {
  if (typeof base64 !== 'string' || !base64) throw new VoiceStoreError(400, '参考音频必须使用有效的 Base64 编码');
  if (base64.length > MAX_BASE64_LENGTH) throw audioTooLarge();

  const padding = base64.endsWith('==') ? 2 : Number(base64.endsWith('='));
  const encoded = base64.slice(0, base64.length - padding);
  if (base64.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(encoded)) {
    throw new VoiceStoreError(400, '参考音频必须使用有效的 Base64 编码');
  }
  if (base64.length / 4 * 3 - padding > MAX_REFERENCE_AUDIO_BYTES) throw audioTooLarge();
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) throw new VoiceStoreError(400, '参考音频必须使用有效的 Base64 编码');
  return validateReferenceAudio(bytes, fileName, mime);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function storeUnavailable(): VoiceStoreError {
  return new VoiceStoreError(500, '音色库或参考音频无法安全访问');
}

function withStoreErrors<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw error instanceof VoiceStoreError ? error : storeUnavailable();
  }
}

function lstatOrMissing(filePath: string): fs.Stats | undefined {
  return fs.lstatSync(filePath, { throwIfNoEntry: false });
}

function safeFile(root: string, fileName: string): { filePath: string; stat: fs.Stats } | undefined {
  const filePath = path.join(root, fileName);
  const stat = lstatOrMissing(filePath);
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(root, fs.realpathSync(filePath)) !== fileName) {
    throw storeUnavailable();
  }
  return { filePath, stat };
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function withSafeFile<T>(root: string, fileName: string, read: (fd: number, stat: fs.Stats) => T): T | undefined {
  const entry = safeFile(root, fileName);
  if (!entry) return undefined;
  const fd = fs.openSync(entry.filePath, READ_FLAGS);
  try {
    const opened = fs.fstatSync(fd);
    const current = safeFile(root, fileName);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(opened, entry.stat) || !current || !sameFile(opened, current.stat)) {
      throw storeUnavailable();
    }
    return read(fd, opened);
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedAudio(fd: number, size: number): Buffer {
  if (size <= 0 || size > MAX_REFERENCE_AUDIO_BYTES) throw storeUnavailable();
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < bytes.length) {
    const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
    if (read === 0) throw storeUnavailable();
    offset += read;
  }
  if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw storeUnavailable();
  return bytes;
}

function isAudioFileOf(id: string, fileName: string): boolean {
  const extension = audioExtension(fileName);
  return !!extension && fileName === `${id}.${extension}`;
}

function parseVoiceProfile(raw: unknown): VoiceProfile {
  if (!raw || typeof raw !== 'object') throw storeUnavailable();
  const {
    id, name, provider, voiceId, localAudioFile, promptText, promptLang, textLang, createdAt,
    note, lastPreviewAt, remoteAudioRoot,
  } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || id.length !== 36 || !UUID.test(id)
    || typeof name !== 'string' || !isTtsProvider(provider) || typeof voiceId !== 'string'
    || typeof promptText !== 'string' || typeof promptLang !== 'string' || typeof textLang !== 'string'
    || typeof createdAt !== 'string' || (note !== undefined && typeof note !== 'string')
    || (lastPreviewAt !== undefined && typeof lastPreviewAt !== 'string')
    || (remoteAudioRoot !== undefined && typeof remoteAudioRoot !== 'string')
    || (localAudioFile !== undefined && (typeof localAudioFile !== 'string' || !isAudioFileOf(id, localAudioFile)))) {
    throw storeUnavailable();
  }
  return { id, name, provider, voiceId, localAudioFile, promptText, promptLang, textLang, createdAt, note, lastPreviewAt, remoteAudioRoot };
}

function loadIndex(root: string): VoiceProfile[] {
  const json = withSafeFile(root, INDEX_FILE, (fd) => fs.readFileSync(fd, 'utf8'));
  if (json === undefined) return [];
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) throw storeUnavailable();
  const profiles = value.map(parseVoiceProfile);
  if (new Set(profiles.map(({ id }) => id)).size !== profiles.length) throw storeUnavailable();
  return profiles;
}

function saveIndex(root: string, profiles: VoiceProfile[]): void {
  safeFile(root, INDEX_FILE);
  writeJsonAtomic(path.join(root, INDEX_FILE), profiles);
}

export function createVoiceStore(dataDir: string) {
  function getRoot(create: boolean): string | undefined {
    const dataPath = path.resolve(dataDir);
    if (create) fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
    const dataStat = lstatOrMissing(dataPath);
    if (!dataStat) return undefined;
    if (!dataStat.isDirectory()) throw storeUnavailable();
    const realData = fs.realpathSync(dataPath);
    if (!sameFile(dataStat, fs.statSync(realData))) throw storeUnavailable();
    const rootPath = path.join(realData, VOICES_DIR);
    if (create) {
      try {
        fs.mkdirSync(rootPath, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const rootStat = lstatOrMissing(rootPath);
    if (!rootStat) return undefined;
    if (!rootStat.isDirectory()) throw storeUnavailable();
    const root = fs.realpathSync(rootPath);
    if (path.relative(realData, root) !== VOICES_DIR || !sameFile(rootStat, fs.statSync(root))) {
      throw storeUnavailable();
    }
    return root;
  }

  function list(): VoiceProfile[] {
    return withStoreErrors(() => {
      const root = getRoot(false);
      return root ? loadIndex(root) : [];
    });
  }

  function create(input: NewVoice, audio?: ReferenceAudio): VoiceProfile {
    const validated = audio && validateReferenceAudio(audio.bytes, `sample.${audio.extension}`, audio.mime);
    return withStoreErrors(() => {
      const root = getRoot(true);
      if (!root) throw storeUnavailable();
      const profiles = loadIndex(root);
      const id = crypto.randomUUID();
      const localAudioFile = validated && `${id}.${validated.extension}`;
      const profile = parseVoiceProfile({ ...input, id, localAudioFile, createdAt: new Date().toISOString() });
      const filePath = localAudioFile && path.join(root, localAudioFile);
      let createdFile = false;
      try {
        if (filePath && validated) {
          const fd = fs.openSync(filePath, 'wx', 0o600);
          createdFile = true;
          try {
            fs.writeFileSync(fd, validated.bytes);
          } finally {
            fs.closeSync(fd);
          }
        }
        saveIndex(root, [...profiles, profile]);
      } catch (error) {
        if (createdFile && localAudioFile) {
          const entry = safeFile(root, localAudioFile);
          if (entry) fs.unlinkSync(entry.filePath);
        }
        throw error;
      }
      return profile;
    });
  }

  function markPreview(id: string): void {
    withStoreErrors(() => {
      const root = getRoot(false);
      if (!root) return;
      const profiles = loadIndex(root);
      const profile = profiles.find((entry) => entry.id === id);
      if (!profile) return;
      profile.lastPreviewAt = new Date().toISOString();
      saveIndex(root, profiles);
    });
  }

  function mergeCloudVoices(input: readonly NewVoice[]): VoiceProfile[] {
    return withStoreErrors(() => {
      if (input.length === 0) return list();
      const root = getRoot(true);
      if (!root) throw storeUnavailable();
      const profiles = loadIndex(root);
      const known = new Set(profiles.filter((profile) => profile.provider === 'siliconflow').map((profile) => profile.voiceId));
      const initialCount = profiles.length;
      const createdAt = new Date().toISOString();
      for (const voice of input) {
        if (known.has(voice.voiceId)) continue;
        profiles.push(parseVoiceProfile({ ...voice, id: crypto.randomUUID(), createdAt }));
        known.add(voice.voiceId);
      }
      if (profiles.length > initialCount) saveIndex(root, profiles);
      return profiles;
    });
  }

  function deleteVoice(id: string): VoiceProfile | undefined {
    return withStoreErrors(() => {
      const root = getRoot(false);
      if (!root) return undefined;
      const profiles = loadIndex(root);
      const profile = profiles.find((entry) => entry.id === id);
      if (!profile) return undefined;
      const fileName = profile.localAudioFile;
      const audioFile = fileName && safeFile(root, fileName);
      saveIndex(root, profiles.filter((entry) => entry.id !== id));
      if (fileName && audioFile) {
        try {
          const current = safeFile(root, fileName);
          if (current) {
            if (!sameFile(audioFile.stat, current.stat)) throw storeUnavailable();
            fs.unlinkSync(current.filePath);
          }
        } catch (error) {
          if (!isMissing(error)) {
            saveIndex(root, profiles);
            throw error;
          }
        }
      }
      return profile;
    });
  }

  function withProfileAudio<T>(profile: VoiceProfile, read: (fd: number, stat: fs.Stats, filePath: string, extension: AudioExtension) => T): T {
    return withStoreErrors(() => {
      const fileName = profile.localAudioFile;
      if (fileName && (profile.id.length !== 36 || !UUID.test(profile.id) || !isAudioFileOf(profile.id, fileName))) {
        throw storeUnavailable();
      }
      const extension = audioExtension(fileName);
      const root = getRoot(false);
      if (root && fileName && extension) {
        const result = withSafeFile(root, fileName, (fd, stat) => read(fd, stat, path.join(root, fileName), extension));
        if (result !== undefined) return result;
      }
      throw new VoiceStoreError(404, '参考音频不存在');
    });
  }

  return {
    list,
    get: (id: string) => list().find((entry) => entry.id === id),
    create,
    mergeCloudVoices,
    markPreview,
    delete: deleteVoice,
    audioPath(profile: VoiceProfile): string {
      return withProfileAudio(profile, (fd, stat, filePath, extension) => {
        if (stat.size > MAX_REFERENCE_AUDIO_BYTES) throw storeUnavailable();
        const header = Buffer.alloc(16);
        const read = fs.readSync(fd, header, 0, header.length, null);
        if (!audioHasMagic(header.subarray(0, read), extension)) throw storeUnavailable();
        return filePath;
      });
    },
    readAudio(profile: VoiceProfile): ReferenceAudio {
      return withProfileAudio(profile, (fd, stat, _filePath, extension) => {
        const bytes = readBoundedAudio(fd, stat.size);
        if (!audioHasMagic(bytes, extension)) throw storeUnavailable();
        return { bytes, extension, mime: REFERENCE_AUDIO_MIME[extension][0] };
      });
    },
  };
}

export const { name, inject, apply, packageId } = definePlugin('ext-tts', ['webui', 'pipeline'], setup);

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
    },
    provider: {
      type: 'select',
      label: '服务协议',
      options: [...TTS_PROVIDERS],
      labels: ['OpenAI 兼容', 'Edge 语音网关', '硅基流动 SiliconFlow', '自建 GPT-SoVITS', 'Fish Speech / Fish Audio', '自定义 OpenAI 兼容克隆'],
      default: 'openai_compatible',
    },
    baseUrl: { type: 'string', label: '服务 Base URL（必填才生效）', default: '' },
    allowPrivateEndpoint: { type: 'boolean', label: '允许私网/回环 TTS 端点（仅受信部署开启）', default: false },
    apiKey: { type: 'string', label: 'API Key', default: '', secret: true },
    model: { type: 'string', label: '模型', default: 'tts-1' },
    voice: { type: 'string', label: '音色 / 语音克隆参考音色 ID', default: 'alloy' },
    voiceProfileId: { type: 'string', label: '当前音色库记录 ID', default: '' },
    sessionVoices: { type: 'json', label: '会话默认音色', default: {},
      help: '完整平台会话键到音色库记录 ID 的映射。优先级：工具指定、会话、人格、全局。' },
    promptLang: { type: 'string', label: '参考语种', default: 'zh' },
    textLang: { type: 'string', label: '目标语种', default: 'zh' },
    remoteAudioRoot: { type: 'string', label: 'GPT-SoVITS 服务侧参考音频目录', default: '' },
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
  voiceProfileId: string;
  sessionVoices: Record<string, string>;
  promptLang: string;
  textLang: string;
  remoteAudioRoot: string;
  format: TtsFormat;
  dualOutput: boolean;
  triggerProbability: number;
  maxChars: number;
  filterMarkdown: boolean;
  timeoutMs: number;
}

const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
const MAX_CLOUD_JSON_BYTES = 1024 * 1024;
const MAX_VOICE_ID = 512;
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

function textField(raw: unknown, limit: number): string {
  return typeof raw === 'string' ? raw.trim().slice(0, limit) : '';
}

function sessionVoices(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('会话音色需要按会话键设置');
  const entries = Object.entries(value);
  if (entries.some(([key, id]) => !parseScopeKey(key) || typeof id !== 'string' || !UUID.test(id))) {
    throw new Error('请使用完整会话键和有效的音色库记录 ID');
  }
  return Object.fromEntries(entries);
}

export function normalizeTtsConfig(raw: Record<string, unknown> = {}): TtsConfig {
  const provider = isTtsProvider(raw.provider) ? raw.provider : 'openai_compatible';
  const format: TtsFormat = raw.format === 'wav' || raw.format === 'opus' ? raw.format : 'mp3';
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'auto' ? 'auto' : 'tool',
    provider,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '',
    allowPrivateEndpoint: raw.allowPrivateEndpoint === true,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
    model: textField(raw.model, 160) || 'tts-1',
    voice: textField(raw.voice, MAX_VOICE_ID) || (['openai_compatible', 'edge_http'].includes(provider) ? 'alloy' : ''),
    voiceProfileId: textField(raw.voiceProfileId, 80),
    sessionVoices: sessionVoices(raw.sessionVoices),
    promptLang: textField(raw.promptLang, 32) || 'zh',
    textLang: textField(raw.textLang, 32) || 'zh',
    remoteAudioRoot: textField(raw.remoteAudioRoot, 512),
    format: provider === 'gpt_sovits' ? 'wav' : format,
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

function validateTtsEndpoint(rawUrl: string, allowPrivateEndpoint: boolean): URL {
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
  if (!allowPrivateEndpoint) {
    try {
      assertPublicHttpUrl(url.href);
    } catch (error) {
      if (error instanceof PublicHttpBlockedError) throw new Error('TTS 端点不能指向私网/回环地址');
      throw error;
    }
  }
  return url;
}

export function ttsEndpointOf(config: TtsConfig, baseUrl: URL): string {
  const base = baseUrl.toString().replace(/\/+$/, '');
  const suffix = config.provider === 'edge_http' || config.provider === 'gpt_sovits' ? '/tts' : '/audio/speech';
  if (config.provider === 'fish_speech') {
    if (base.endsWith('/v1/tts')) return base;
    return base.endsWith('/v1') ? `${base}/tts` : `${base}/v1/tts`;
  }
  return base.endsWith(suffix) ? base : `${base}${suffix}`;
}

function responseMime(format: TtsFormat): string {
  return AUDIO_MIME[format];
}

async function readBoundedResponse(response: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const tooLarge = `${label}超过 ${maxBytes} bytes 上限`;
  const declared = Number(response.headers.get('content-length') ?? '');
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(tooLarge);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel(new Error('TTS audio too large')).catch(() => {});
        throw new Error(tooLarge);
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

function redactTtsError(error: unknown, apiKey: string, baseUrl = ''): string {
  let text = error instanceof Error ? error.message : String(error);
  if (apiKey) text = text.split(apiKey).join('[REDACTED]');
  if (baseUrl) {
    try {
      const { hostname, host } = new URL(baseUrl);
      if (host) text = text.replaceAll(host, '[REDACTED]');
      if (hostname && hostname !== host) text = text.replaceAll(hostname, '[REDACTED]');
    } catch { /* invalid URLs are reported without their original text */ }
  }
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
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED]')
    .replace(/\b(?:localhost|[a-z0-9.-]+\.(?:internal|local|localhost))(?::\d+)?\b/gi, '[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|\[[a-f0-9:%]+\](?::\d+)?/gi, '[REDACTED]')
    .slice(0, 800);
}

type VoiceStore = ReturnType<typeof createVoiceStore>;

function resolveVoiceProfile(store: VoiceStore, cfg: TtsConfig, overrides?: SynthesisOverrides): VoiceProfile | undefined {
  const selector = overrides?.voice || overrides?.voiceProfileId || cfg.voiceProfileId;
  if (!selector) return undefined;
  const profiles = store.list();
  const byId = profiles.find((entry) => entry.id === selector);
  if (byId && byId.provider !== cfg.provider) throw new VoiceStoreError(400, '所选音色与当前服务协议不匹配');
  if (byId) return byId;
  if (!overrides?.voice) throw new VoiceStoreError(404, '所选音色已不存在，请从音色库重新选择');
  const matching = profiles.filter((entry) => entry.provider === cfg.provider && entry.name === selector);
  if (matching.length > 1) throw new VoiceStoreError(400, '有多个同名音色，请指定音色 ID');
  return matching[0];
}

interface SynthesisOverrides {
  voice?: string;
  voiceProfileId?: string;
  model?: string;
  format?: TtsFormat;
}

function referencePath(store: VoiceStore, profile: VoiceProfile, remoteAudioRoot: string): string {
  const local = store.audioPath(profile);
  const root = profile.remoteAudioRoot || remoteAudioRoot;
  if (!root) return local;
  if (root.startsWith('/') && !root.startsWith('//')) return path.posix.join(root, path.basename(local));
  if (/^[A-Za-z]:[\\/]/.test(root)) return path.win32.join(root, path.basename(local));
  throw new VoiceStoreError(400, '服务侧参考音频目录必须是绝对路径');
}

function synthesisRequest(
  cfg: TtsConfig, store: VoiceStore, text: string, voice: string, model: string, format: TtsFormat,
  profile?: VoiceProfile,
): RequestInit {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: responseMime(format) };
  let body: Record<string, unknown>;
  switch (cfg.provider) {
    case 'edge_http':
      body = { text, voice, format };
      break;
    case 'gpt_sovits':
      if (!profile?.localAudioFile) throw new VoiceStoreError(400, '请先从音色库选择带参考音频的音色');
      body = {
        text, text_lang: profile.textLang, ref_audio_path: referencePath(store, profile, cfg.remoteAudioRoot),
        prompt_text: profile.promptText, prompt_lang: profile.promptLang, media_type: format,
      };
      break;
    case 'fish_speech':
      if (model !== 'tts-1') headers.model = model;
      body = { text, format };
      if (profile?.localAudioFile) {
        // Fish Speech accepts JSON base64, as well as binary audio in MessagePack.
        body.references = [{ audio: store.readAudio(profile).bytes.toString('base64'), text: profile.promptText }];
      } else if (voice) body.reference_id = voice;
      else throw new VoiceStoreError(400, '请填写参考音色 ID 或选择带参考音频的音色');
      break;
    default:
      body = { model, input: text, voice, response_format: format };
  }
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

function ensureCacheDir(dataDir: string): string {
  let root = path.resolve(dataDir);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw storeUnavailable();
  root = fs.realpathSync(root);
  for (const child of ['cache', 'ext-tts']) {
    root = path.join(root, child);
    if (!lstatOrMissing(root)) fs.mkdirSync(root, { mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory() || path.relative(root, fs.realpathSync(root))) throw storeUnavailable();
  }
  return root;
}

function cleanupCache(dataDir: string): void {
  try {
    const root = ensureCacheDir(dataDir);
    const cutoff = Date.now() - MAX_CACHE_AGE_MS;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^(?:[a-f0-9]{16}-)?[a-f0-9-]{36}\.(mp3|wav|opus)$/.test(entry.name)
        || !UUID.test(entry.name.split('.')[0].slice(-36))) continue;
      const full = path.join(root, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.nlink !== 1 || !stat.isFile() || stat.mtimeMs >= cutoff) continue;
      fs.unlinkSync(full);
    }
  } catch {
    // 缓存清理是旁路，失败不影响合成与回复。
  }
}

function writeAudioCache(dataDir: string, bytes: Uint8Array, format: TtsFormat, telegramScope?: string): string {
  return withStoreErrors(() => {
    const root = ensureCacheDir(dataDir);
    const prefix = telegramScope ? `${scopeHashOf(telegramScope)}-` : '';
    const filePath = path.join(root, `${prefix}${crypto.randomUUID()}.${format}`);
    fs.writeFileSync(filePath, bytes, { mode: 0o600, flag: 'wx' });
    return filePath;
  });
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

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const cfg = normalizeTtsConfig(config);
  const log = pluginLogger(ctx, name);
  const dataDir = typeof config.__dataDir === 'string'
    ? path.resolve(config.__dataDir)
    : (ctx.get('storage')?.dataDir ?? path.resolve('data'));
  const configured = cfg.enabled && Boolean(cfg.baseUrl);
  const voices = createVoiceStore(dataDir);
  const redact = (value: unknown) => redactTtsError(value, cfg.apiKey, cfg.baseUrl);
  const lifecycle = new AbortController();
  const turnScopes = new WeakMap<UnifiedMessageEvent, string>();
  const telegramFallbacks = new WeakMap<UnifiedMessageEvent, { path: string; text: string }>();
  ctx.on('turn/started', ({ event, platformScopeKey }) => { turnScopes.set(event, platformScopeKey); });

  function selection(event?: UnifiedMessageEvent, explicit?: string, req?: PipelineRequest) {
    if (!event) return { overrides: { voice: explicit }, telegramScope: undefined };
    const snapshot = snapshotToolEvent(event);
    if (event.synthetic || [snapshot.allowedTools, req?.decision.allowedTools].some((tools) => tools && !tools.includes('tts_speak'))) {
      throw new VoiceStoreError(403, '当前回合不允许语音合成');
    }
    const scope = req?.platformScopeKey ?? turnScopes.get(event) ?? scopeKeyOf(event);
    const telegramScope = /^telegram(?:-[a-z][a-z0-9_]{0,23})?:/.test(scope) ? scope : undefined;
    const personaId = snapshot.personaContext?.personaId ?? req?.decision.personaId;
    const profileId = explicit ? undefined : cfg.sessionVoices[scope]
      ?? (personaId ? ctx.get('cognitive')?.personas.get(personaId)?.preferences?.voiceProfileId : undefined);
    return { overrides: { voice: explicit, voiceProfileId: profileId }, telegramScope };
  }

  cleanupCache(dataDir);
  const sweepTimer = setInterval(() => cleanupCache(dataDir), CACHE_SWEEP_MS);
  sweepTimer.unref?.();
  ctx.effect(() => () => { lifecycle.abort(); clearInterval(sweepTimer); });

  async function requestTts<T>(
    endpoint: (base: URL) => string,
    init: RequestInit,
    read: (response: Response) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!cfg.baseUrl) throw new VoiceStoreError(400, '请先保存语音服务地址');
    signal = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
    signal.throwIfAborted();
    const baseUrl = validateTtsEndpoint(cfg.baseUrl, cfg.allowPrivateEndpoint);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(cfg.timeoutMs);
    const headers = new Headers(init.headers);
    if (cfg.apiKey) headers.set('Authorization', `Bearer ${cfg.apiKey}`);
    let response: Response;
    try {
      const fetchEndpoint = cfg.allowPrivateEndpoint ? fetch : fetchPublicHttp;
      response = await fetchEndpoint(endpoint(baseUrl), {
        ...init,
        headers,
        signal: AbortSignal.any([signal, timeout]),
        redirect: 'error',
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error(`TTS 服务请求超时（${cfg.timeoutMs}ms）`);
      if (error instanceof PublicHttpBlockedError) throw new Error('TTS 端点不能指向私网/回环地址');
      const detail = redact(error);
      throw new Error(detail.includes('[REDACTED]') ? 'TTS 服务连接失败 [REDACTED]' : 'TTS 服务连接失败');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`TTS 服务返回 HTTP ${response.status}`);
    }
    const result = await read(response);
    signal.throwIfAborted();
    timeout.throwIfAborted();
    return result;
  }

  async function synthesize(text: string, overrides?: SynthesisOverrides, signal?: AbortSignal) {
    if (!cfg.baseUrl) throw new VoiceStoreError(400, '请先保存语音服务地址');
    signal?.throwIfAborted();
    const profile = resolveVoiceProfile(voices, cfg, overrides);
    const voice = profile?.voiceId ?? (overrides?.voice || cfg.voice);
    const model = overrides?.model || cfg.model;
    const format = cfg.provider === 'gpt_sovits' ? 'wav' : overrides?.format ?? cfg.format;
    const init = synthesisRequest(cfg, voices, text, voice, model, format, profile);
    const bytes = await requestTts((base) => ttsEndpointOf(cfg, base), init, async (response) => {
      const audio = await readBoundedResponse(response, MAX_AUDIO_BYTES, 'TTS 音频');
      if (!audio.byteLength) throw new Error('TTS 服务返回了空音频');
      return audio;
    }, signal);
    return { bytes, mimeType: responseMime(format), format, profileId: profile?.id };
  }

  function cloudRequest<T>(suffix: string, init: RequestInit, read: (response: Response) => Promise<T>) {
    if (cfg.provider !== 'siliconflow' || !cfg.apiKey) throw new VoiceStoreError(400, '请先保存硅基流动服务设置和密钥');
    return requestTts((url) => {
      const base = url.toString().replace(/\/+$/, '').replace(/\/audio\/speech$/, '');
      return `${base}${suffix}`;
    }, init, read);
  }

  async function cloudJson(response: Response): Promise<Record<string, unknown>> {
    const bytes = await readBoundedResponse(response, MAX_CLOUD_JSON_BYTES, '云端音色响应');
    try {
      const json: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
      if (json && typeof json === 'object' && !Array.isArray(json)) return json as Record<string, unknown>;
    } catch { /* do not expose the remote response body */ }
    throw new Error('云端音色响应格式无效');
  }

  async function deleteCloudVoice(uri: string): Promise<void> {
    await cloudRequest('/audio/voice/deletions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri }),
    }, async (response) => { await response.body?.cancel().catch(() => {}); });
  }

  function routeError(res: WebuiResponse | undefined, error: unknown) {
    const status = error instanceof VoiceStoreError ? error.status : 502;
    return sendJson(res, status, { ok: false, error: redact(error) });
  }

  function publicVoice({ remoteAudioRoot: _remoteAudioRoot, ...profile }: VoiceProfile) {
    return profile;
  }

  if (configured && cfg.mode === 'tool') {
    const disposeTool = ctx.pipeline.registerTool({
      name: 'tts_speak',
      description: '当用户希望听到语音时，将给定文本合成为一条语音消息发送到当前会话。可使用默认音色或指定音色名称、音色库 ID。语音会随本轮回复自动发送；若用户同时需要详细文字清单或长正文，请在本轮最终回复中完整输出。',
      resident: false,
      triggers: ['发语音', '读给我听', '用语音回复', '语音', '朗读', '念给我', '读给我', '用声音', 'tts', 'read aloud', 'voice message', 'say it aloud', 'speak'],
      timeoutMs: cfg.timeoutMs,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要朗读的文本。', maxLength: cfg.maxChars },
          voice: { type: 'string', description: '可选音色名称或 ID。留空时使用已配置的默认音色。', maxLength: MAX_VOICE_ID },
        },
        required: ['text'],
        additionalProperties: false,
      },
      async execute(args, { signal, event }) {
        signal.throwIfAborted();
        const text = cleanTtsText(typeof args?.text === 'string' ? args.text : '', cfg.filterMarkdown);
        if (!text) throw new Error('text 不能为空或仅包含代码块/Markdown');
        if (text.length > cfg.maxChars) throw new Error(`text 超过 maxChars（${cfg.maxChars}）`);
        const voice = textField(args.voice, MAX_VOICE_ID);
        const { overrides, telegramScope } = selection(event, voice);
        try {
          const audio = await synthesize(text, overrides, signal);
          signal.throwIfAborted();
          lifecycle.signal.throwIfAborted();
          const record = writeAudioCache(dataDir, audio.bytes, audio.format, telegramScope);
          if (!cfg.dualOutput && telegramScope && event && !telegramFallbacks.has(event)) {
            telegramFallbacks.set(event, { path: record, text });
          }
          return {
            ...(cfg.dualOutput ? { text } : {}),
            records: [record],
          };
        } catch (error) {
          signal.throwIfAborted();
          lifecycle.signal.throwIfAborted();
          log.warn(`TTS 合成失败，已回退文本：${redact(error)}`);
          return { text };
        }
      },
    });
    ctx.effect(() => disposeTool);
  }

  ctx.on('bot/after-llm', async (req: PipelineRequest, reply: ReplyContent) => {
    if (!configured || req.signal?.aborted || lifecycle.signal.aborted) return undefined;
    if (cfg.mode === 'tool') {
      const fallback = telegramFallbacks.get(req.event);
      if (fallback && typeof reply !== 'string' && !reply.text && reply.records?.length === 1 && reply.records[0] === fallback.path) {
        return { ...reply, text: fallback.text, textAsVoiceFallback: true };
      }
      return undefined;
    }
    if (shouldSkipReply(reply, req.event)) return undefined;
    if (cfg.triggerProbability <= 0 || Math.random() >= cfg.triggerProbability) return undefined;
    const text = cleanTtsText(textOfReply(reply), cfg.filterMarkdown);
    if (!text || text.length > cfg.maxChars) return undefined;
    try {
      const { overrides, telegramScope } = selection(req.event, undefined, req);
      const audio = await synthesize(text, overrides, req.signal);
      req.signal?.throwIfAborted();
      lifecycle.signal.throwIfAborted();
      const filePath = writeAudioCache(dataDir, audio.bytes, audio.format, telegramScope);
      const base = replyBase(reply);
      return {
        ...base,
        ...(cfg.dualOutput ? {} : telegramScope ? { textAsVoiceFallback: true }
          : { text: '', segments: undefined, segmentDelaysMs: undefined }),
        records: [filePath],
      };
    } catch (error) {
      if (req.signal?.aborted || lifecycle.signal.aborted) return undefined;
      log.warn(`TTS 合成失败，已原样放行文本：${redact(error)}`);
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
    model: statusText(cfg.model),
    voice: statusText(cfg.voice),
    voiceProfileId: statusText(cfg.voiceProfileId),
    format: cfg.format,
    dualOutput: cfg.dualOutput,
    triggerProbability: cfg.triggerProbability,
    maxChars: cfg.maxChars,
    filterMarkdown: cfg.filterMarkdown,
    timeoutMs: cfg.timeoutMs,
    allowPrivateEndpoint: cfg.allowPrivateEndpoint,
    configured,
  }));

  function statusText(value: string): string {
    const safe = redact(value);
    // Values are shown only when redaction did not detect endpoint or secret data.
    return safe === value ? value : '';
  }

  ctx.webui.registerRoute(name, 'GET', '/voices', async (req, res) => {
    try {
      if (req.query?.sync === '1' && cfg.provider === 'siliconflow') {
        const remote = await cloudRequest('/audio/voice/list', { method: 'GET' }, cloudJson);
        if (!Array.isArray(remote.results)) throw new Error('云端音色列表格式无效');
        const incoming = remote.results.flatMap((item: unknown) => {
          if (!item || typeof item !== 'object') return [];
          const data = item as Record<string, unknown>;
          const uri = siliconVoiceUri(data.uri);
          if (!uri) return [];
          const title = textField(data.customName, 80) || textField(uri.split(':')[1], 80) || '云端音色';
          return [{
            name: statusText(title) || '云端音色', provider: 'siliconflow' as const, voiceId: uri,
            promptText: '', promptLang: '', textLang: '',
          }];
        });
        return { ok: true, voices: voices.mergeCloudVoices(incoming).map(publicVoice) };
      }
      return { ok: true, voices: voices.list().map(publicVoice) };
    } catch (error) {
      return routeError(res, error);
    }
  });

  function siliconVoiceUri(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length > MAX_VOICE_ID || !/^speech:[^\s\x00-\x1f\x7f]+$/.test(raw)) return '';
    return statusText(raw);
  }

  ctx.webui.registerRoute(name, 'POST', '/voices', async (req, res) => {
    try {
      const body = req.body ?? {};
      const title = textField(body.name, 80);
      if (!title) throw new VoiceStoreError(400, '请填写音色名称');
      const provider = cfg.provider;
      const promptText = textField(body.promptText, 2000);
      const promptLang = textField(body.promptLang, 32) || cfg.promptLang;
      const textLang = textField(body.textLang, 32) || cfg.textLang;
      const note = textField(body.note, 500);
      const remoteAudioRoot = provider === 'gpt_sovits' ? textField(body.remoteAudioRoot, 512) : '';
      if (remoteAudioRoot && !/^\/(?!\/)|^[A-Za-z]:[\\/]/.test(remoteAudioRoot)) {
        throw new VoiceStoreError(400, '服务侧参考音频目录必须是绝对路径');
      }
      let voiceId = textField(body.voiceId, MAX_VOICE_ID);
      const cloning = provider === 'siliconflow' || provider === 'gpt_sovits' || provider === 'fish_speech';
      const audio = body.audioBase64 === undefined ? undefined : decodeReferenceAudio(body.audioBase64, body.fileName, body.mimeType);
      if (audio && !cloning) throw new VoiceStoreError(400, '该协议使用网关已有的音色 ID');
      if (audio && voiceId) throw new VoiceStoreError(400, '请选择上传参考音频或登记已有音色');
      if (audio && !promptText) throw new VoiceStoreError(400, '请填写参考音频的台词');
      if (provider === 'gpt_sovits' && !audio) throw new VoiceStoreError(400, 'GPT-SoVITS 需要参考音频');
      if (!audio && !voiceId) throw new VoiceStoreError(400, '请填写音色 ID 或上传参考音频');
      if (provider === 'siliconflow' && voiceId && !siliconVoiceUri(voiceId)) {
        throw new VoiceStoreError(400, '硅基流动克隆音色 ID 应以 speech: 开头');
      }
      if (provider === 'siliconflow' && audio) {
        voices.list(); // Validate local storage before creating a remote voice.
        const form = new FormData();
        form.set('model', cfg.model);
        form.set('customName', title);
        form.set('text', promptText);
        form.set('file', new Blob([Uint8Array.from(audio.bytes)], { type: audio.mime }), `reference.${audio.extension}`);
        const uploaded = await cloudRequest('/uploads/audio/voice', { method: 'POST', body: form }, cloudJson);
        voiceId = siliconVoiceUri(uploaded.uri);
        if (!voiceId) throw new Error('硅基流动未返回有效的音色 ID');
      }
      try {
        const voice = voices.create({
          name: title, provider, voiceId, promptText, promptLang, textLang,
          ...(note ? { note } : {}), ...(remoteAudioRoot ? { remoteAudioRoot } : {}),
        }, provider !== 'siliconflow' || body.keepLocal === true ? audio : undefined);
        return { ok: true, voice: publicVoice(voice) };
      } catch (error) {
        if (provider === 'siliconflow' && audio) {
          try { await deleteCloudVoice(voiceId); }
          catch { throw new Error('本地保存失败，云端音色可能仍存在，请在云端音色列表核对'); }
        }
        throw error;
      }
    } catch (error) {
      return routeError(res, error);
    }
  }, { maxBodyBytes: 16 * 1024 * 1024 });

  ctx.webui.registerRoute(name, 'GET', '/voices/:id/sample', (req, res) => {
    try {
      const voice = voices.get(req.params?.id ?? '');
      if (!voice?.localAudioFile) throw new VoiceStoreError(404, '参考音频不存在');
      const audio = voices.readAudio(voice);
      res?.writeHead?.(200, {
        'Content-Type': audio.mime, 'Content-Length': audio.bytes.length,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      });
      res?.end?.(audio.bytes);
    } catch (error) {
      return routeError(res, error);
    }
  });

  ctx.webui.registerRoute(name, 'DELETE', '/voices/:id', async (req, res) => {
    try {
      const voice = voices.delete(req.params?.id ?? '');
      if (!voice) throw new VoiceStoreError(404, '所选音色已不存在');
      if (req.query?.remote === '1' && voice.provider === 'siliconflow') {
        try { await deleteCloudVoice(voice.voiceId); }
        catch (error) { return { ok: true, warning: `本地音色已删除，云端删除失败：${redact(error)}` }; }
      }
      return { ok: true };
    } catch (error) {
      return routeError(res, error);
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/preview', async (req: WebuiRequest, res?: WebuiResponse) => {
    const text = cleanTtsText(String(req.body?.text ?? ''), cfg.filterMarkdown);
    if (!text) return sendJson(res, 400, { ok: false, error: 'text 不能为空或仅包含代码块/Markdown' });
    if (text.length > cfg.maxChars) {
      return sendJson(res, 400, { ok: false, error: `text 超过 maxChars（${cfg.maxChars}）` });
    }
    const rawProfileId = textField(req.body?.voiceProfileId, 80);
    const rawVoice = textField(req.body?.voice, MAX_VOICE_ID);
    const rawModel = textField(req.body?.model, 160);
    const rawFormat = req.body?.format === 'wav' || req.body?.format === 'opus' || req.body?.format === 'mp3'
      ? req.body.format
      : undefined;
    try {
      const audio = await synthesize(text, {
        ...(rawProfileId ? { voiceProfileId: rawProfileId } : { voice: rawVoice }),
        ...(rawModel ? { model: rawModel } : {}),
        ...(rawFormat ? { format: rawFormat } : {}),
      });
      if (audio.profileId) voices.markPreview(audio.profileId);
      return {
        ok: true,
        audioBase64: Buffer.from(audio.bytes).toString('base64'),
        mimeType: audio.mimeType,
      };
    } catch (error) {
      return routeError(res, error);
    }
  });
}
