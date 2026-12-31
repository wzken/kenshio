import * as React from 'react';
import { MessageSquare, Play, RefreshCw, RotateCcw, Save, SlidersHorizontal, Sparkles, Volume2, Waves } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  PasswordInput,
  Select,
  Slider,
  Switch,
  Textarea,
} from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { emitToast } from '../../lib/use-toast';
import { api, cn, configActivationFailure, errorCopy, savePluginConfig } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection } from './shared';
import { TtsAudioPlayer, TtsLanguageSelect, TtsVoiceLibrary } from './TtsVoiceLibrary';
import { TtsSessionVoices } from './TtsSessionVoices';
import { TTS_PROVIDERS, type TtsProvider, type VoiceProfile } from './tts-options';

interface TtsStatus {
  enabled: boolean;
  mode: 'tool' | 'auto';
  provider: TtsProvider;
  model: string;
  voice: string;
  format: 'mp3' | 'wav' | 'opus';
  dualOutput: boolean;
  triggerProbability: number;
  maxChars: number;
  filterMarkdown?: boolean;
  timeoutMs?: number;
  allowPrivateEndpoint?: boolean;
  configured: boolean;
}

interface TtsDraft {
  enabled: boolean;
  mode: TtsStatus['mode'];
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
  format: 'mp3' | 'wav' | 'opus';
  dualOutput: boolean;
  triggerProbability: number;
  maxChars: number;
  filterMarkdown: boolean;
  timeoutMs: number;
}

const DEFAULT_DRAFT: TtsDraft = {
  enabled: false,
  mode: 'tool',
  provider: 'openai_compatible',
  baseUrl: '',
  allowPrivateEndpoint: false,
  apiKey: '',
  model: 'tts-1',
  voice: 'alloy',
  voiceProfileId: '',
  sessionVoices: {},
  promptLang: 'zh',
  textLang: 'zh',
  remoteAudioRoot: '',
  format: 'mp3',
  dualOutput: true,
  triggerProbability: 1,
  maxChars: 300,
  filterMarkdown: true,
  timeoutMs: 15000,
};

const MODE_OPTIONS = [
  {
    value: 'tool',
    label: '按需语音（推荐）',
    description: '用户提出语音请求时，由 AI 调用工具发送语音。你可以试试「用语音回复」或「读给我听」。',
    Icon: MessageSquare,
  },
  {
    value: 'auto',
    label: '概率自动转语音',
    description: '符合条件的回复按设定概率转成语音。',
    Icon: Waves,
  },
] as const;

const PROBABILITY_PRESETS = [
  { label: '关闭 0%', value: 0 },
  { label: '偶发 20%', value: 0.2 },
  { label: '适中 35%', value: 0.35 },
  { label: '高频 60%', value: 0.6 },
  { label: '必发 100%', value: 1 },
] as const;

const VOICE_PRESETS = [
  { label: 'alloy（通用）', value: 'alloy', provider: 'openai_compatible' },
  { label: 'nova（柔和）', value: 'nova', provider: 'openai_compatible' },
  { label: 'shimmer（清亮）', value: 'shimmer', provider: 'openai_compatible' },
  { label: '晓晓（Edge 中文）', value: 'zh-CN-XiaoxiaoNeural', provider: 'edge_http' },
] as const;

const SAMPLE_LINES = [
  '你好，这是一条语音合成试听测试，用来检查当前音色与语速。',
  '刚帮你记下这件事啦，明天早上我再提醒你。',
  '今天天气不错，要不要出门走走放松一下？',
] as const;

function toDraft(raw: Record<string, unknown> | undefined, fallback?: TtsStatus | null): TtsDraft {
  const num = (value: unknown, min: number, max: number, def: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : def;
  };
  const providerValue = raw?.provider ?? fallback?.provider;
  const provider = typeof providerValue === 'string' && Object.hasOwn(TTS_PROVIDERS, providerValue)
    ? providerValue as TtsProvider : 'openai_compatible';
  const rawFormat = raw?.format ?? fallback?.format;
  const format = rawFormat === 'wav' || rawFormat === 'opus' ? rawFormat : 'mp3';
  return {
    enabled: raw?.enabled !== undefined ? raw.enabled === true : Boolean(fallback?.enabled),
    mode: fallback?.mode ?? (raw?.mode === 'auto' ? 'auto' : 'tool'),
    provider,
    baseUrl: typeof raw?.baseUrl === 'string' ? raw.baseUrl : '',
    allowPrivateEndpoint: raw?.allowPrivateEndpoint !== undefined
      ? raw.allowPrivateEndpoint === true
      : Boolean(fallback?.allowPrivateEndpoint),
    apiKey: '',
    model: typeof raw?.model === 'string' ? raw.model : TTS_PROVIDERS[provider].defaultModel,
    voice: typeof raw?.voice === 'string' ? raw.voice : TTS_PROVIDERS[provider].defaultVoice,
    voiceProfileId: typeof raw?.voiceProfileId === 'string' ? raw.voiceProfileId : '',
    sessionVoices: Object.fromEntries(Object.entries(raw?.sessionVoices ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    promptLang: typeof raw?.promptLang === 'string' ? raw.promptLang : 'zh',
    textLang: typeof raw?.textLang === 'string' ? raw.textLang : 'zh',
    remoteAudioRoot: typeof raw?.remoteAudioRoot === 'string' ? raw.remoteAudioRoot : '',
    format,
    dualOutput: raw?.dualOutput !== undefined ? raw.dualOutput !== false : (fallback?.dualOutput ?? true),
    triggerProbability: num(raw?.triggerProbability ?? fallback?.triggerProbability, 0, 1, 1),
    maxChars: Math.round(num(raw?.maxChars ?? fallback?.maxChars, 20, 2000, 300)),
    filterMarkdown: raw?.filterMarkdown !== undefined ? raw.filterMarkdown !== false : (fallback?.filterMarkdown ?? true),
    timeoutMs: Math.round(num(raw?.timeoutMs ?? fallback?.timeoutMs, 3000, 60000, 15000)),
  };
}

export function TtsView({ pluginName }: { pluginName: string }) {
  const [status, setStatus] = React.useState<TtsStatus | null>(null);
  const [savedDraft, setSavedDraft] = React.useState<TtsDraft>(DEFAULT_DRAFT);
  const [draft, setDraft] = React.useState<TtsDraft>(DEFAULT_DRAFT);
  const [dirty, setDirty] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [requiresRestart, setRequiresRestart] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const [keyConfigured, setKeyConfigured] = React.useState(false);
  const [settingId, setSettingId] = React.useState<string | null>(null);
  const [voices, setVoices] = React.useState<VoiceProfile[]>([]);
  const [voicesLoading, setVoicesLoading] = React.useState(true);
  const [voicesError, setVoicesError] = React.useState('');

  const [previewText, setPreviewText] = React.useState<string>(SAMPLE_LINES[0]);
  const [previewing, setPreviewing] = React.useState(false);
  const [previewSelection, setPreviewSelection] = React.useState('');
  const [previewAudio, setPreviewAudio] = React.useState<{ audio: Blob; name: string } | null>(null);
  const previewSection = React.useRef<HTMLDivElement>(null);
  const configPath = `/api/configs/${encodeURIComponent(`plugin:${pluginName}`)}`;

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [statusData, configData] = await Promise.all([
        extApi<TtsStatus>(pluginName, 'GET', 'status'),
        api<{ data?: Record<string, unknown> }>('GET', configPath),
      ]);
      const nextDraft = toDraft(configData.data, statusData);
      setKeyConfigured(Boolean(configData.data?.apiKey));
      setStatus(statusData);
      setSavedDraft(nextDraft);
      setDraft(nextDraft);
      setDirty(false);
      setError('');
    } catch (err) {
      setError(errorCopy('语音合成状态加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [configPath, pluginName]);

  const loadVoices = React.useCallback(async (sync = false) => {
    setVoicesLoading(true);
    setVoicesError('');
    try {
      const result = await extApi<{ ok: true; voices: VoiceProfile[] }>(pluginName, 'GET', sync ? 'voices?sync=1' : 'voices');
      setVoices(result.voices);
      if (sync) emitToast('云端音色已同步', 'success');
    } catch (err) {
      setVoicesError(errorCopy(sync ? '同步云端音色失败' : '音色库加载失败',
        sync ? '请检查硅基流动服务设置后重试' : '请刷新后重试', err));
    } finally {
      setVoicesLoading(false);
    }
  }, [pluginName]);

  React.useEffect(() => {
    void load();
    void loadVoices();
  }, [load, loadVoices]);

  const update = <K extends keyof TtsDraft>(key: K, value: TtsDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  };

  const updateProvider = (provider: TtsProvider) => {
    if (draft.provider === provider || (dirty && !window.confirm('切换服务将重置地址、密钥、模型和音色，继续吗？'))) return;
    const next = TTS_PROVIDERS[provider];
    setDraft((prev) => provider === savedDraft.provider
      ? { ...prev, provider, baseUrl: savedDraft.baseUrl, model: savedDraft.model, voice: savedDraft.voice,
          voiceProfileId: savedDraft.voiceProfileId, format: savedDraft.format, apiKey: '' }
      : { ...prev, provider, baseUrl: '', model: next.defaultModel, voice: next.defaultVoice,
          voiceProfileId: '', format: provider === 'gpt_sovits' ? 'wav' : prev.format, apiKey: '' });
    setDirty(true);
  };

  const updateVoice = (voice: string) => {
    setDraft((prev) => ({ ...prev, voice, voiceProfileId: '' }));
    setDirty(true);
  };

  const resetDraft = () => {
    if (!window.confirm('撤销未保存的语音设置？')) return;
    setDraft(savedDraft);
    setDirty(false);
  };

  const save = async () => {
    const trimmedBase = draft.baseUrl.trim();
    if (draft.enabled && !trimmedBase) {
      setError('启用出站语音合成前，请先填写服务地址。');
      return;
    }
    if (draft.enabled && draft.provider === 'siliconflow' && !draft.apiKey.trim() &&
      (!keyConfigured || draft.provider !== savedDraft.provider || trimmedBase !== savedDraft.baseUrl)) {
      setError('启用硅基流动服务前，请填写 API 密钥。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const sameEndpoint = draft.provider === savedDraft.provider && trimmedBase === savedDraft.baseUrl;
      const payload = {
        ...draft,
        baseUrl: trimmedBase,
        apiKey: draft.apiKey.trim() || (sameEndpoint ? undefined : ''),
        model: draft.model.trim() || TTS_PROVIDERS[draft.provider].defaultModel,
        voice: draft.voice.trim() || TTS_PROVIDERS[draft.provider].defaultVoice,
        remoteAudioRoot: draft.remoteAudioRoot.trim(),
        format: draft.provider === 'gpt_sovits' ? 'wav' : draft.format,
        triggerProbability: Math.round(Math.max(0, Math.min(1, draft.triggerProbability)) * 100) / 100,
        maxChars: Math.round(Math.max(20, Math.min(2000, draft.maxChars || 300))),
        timeoutMs: Math.round(Math.max(3000, Math.min(60000, draft.timeoutMs || 15000))),
      };
      const result = await savePluginConfig('PUT', configPath, { data: payload });
      if (result.activationFailed) {
        setError(configActivationFailure(result));
        return;
      }
      setRequiresRestart(Boolean(result.requiresRestart));
      emitToast(result.requiresRestart ? '语音合成配置已保存，重启后生效' : '语音合成配置已保存并即时生效', 'success');
      if (draft.provider !== savedDraft.provider) {
        setPreviewSelection('');
        setPreviewAudio(null);
      }
      await load();
    } catch (err) {
      const message = errorCopy('保存语音合成配置失败', '请检查服务地址与参数后重试', err);
      setError(message);
      emitToast(message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveCurrentVoice = async (voice?: VoiceProfile): Promise<boolean> => {
    if (dirty || saving || loading) {
      emitToast('请先保存或撤销语音设置，再切换音色', 'info');
      return false;
    }
    const changes: Partial<TtsDraft> = voice
      ? { voice: voice.voiceId || voice.id, voiceProfileId: voice.id }
      : { voice: TTS_PROVIDERS[savedDraft.provider].defaultVoice, voiceProfileId: '', enabled: false };
    setSaving(true);
    setSettingId(voice?.id ?? null);
    setError('');
    try {
      const next = { ...savedDraft, ...changes };
      const result = await savePluginConfig('PUT', configPath, { data: { ...next, apiKey: undefined } });
      if (result.activationFailed) {
        emitToast(configActivationFailure(result), 'error');
        return false;
      }
      setRequiresRestart(Boolean(result.requiresRestart));
      setSavedDraft(next);
      setDraft((prev) => prev.provider === savedDraft.provider ? { ...prev, ...changes } : prev);
      if (voice) emitToast(result.requiresRestart ? '音色设置已保存，重启后生效' : '已设为当前音色', 'success');
      try {
        setStatus(await extApi<TtsStatus>(pluginName, 'GET', 'status'));
      } catch (err) {
        setError(errorCopy('音色设置已保存，状态加载失败', '请刷新后核对', err));
      }
      return true;
    } catch (err) {
      const message = errorCopy('保存当前音色失败', '请检查语音合成配置后重试', err);
      setError(message);
      emitToast(message, 'error');
      return false;
    } finally {
      setSaving(false);
      setSettingId(null);
    }
  };

  const libraryConnected = Boolean(savedDraft.baseUrl) && (savedDraft.provider !== 'siliconflow' || keyConfigured);
  const canPreview = Boolean(status) && libraryConnected;
  const providerEditing = draft.provider !== savedDraft.provider;
  const matchingVoices = voices.filter((voice) => voice.provider === savedDraft.provider);
  const liveVoice = matchingVoices.find((voice) => voice.id === savedDraft.voiceProfileId);
  const manualPreview = !providerEditing && draft.provider !== 'gpt_sovits'
    && Boolean(draft.voice.trim()) && draft.voice !== savedDraft.voice;
  const selectedVoice = matchingVoices.find((voice) => voice.id === previewSelection);
  const previewValue = selectedVoice?.id ?? (previewSelection === 'draft' && manualPreview ? 'draft' : '');

  const runPreview = async (voice?: VoiceProfile) => {
    if (!canPreview || previewing) return;
    const text = previewText.trim();
    if (!text) {
      emitToast('请输入试听文案后再合成', 'error');
      return;
    }
    setError('');
    setPreviewing(true);
    try {
      const profile = voice ?? selectedVoice;
      const useDraftVoice = !profile && previewValue === 'draft';
      const res = await extApi<{ ok?: boolean; audioBase64?: string; mimeType?: string; error?: string }>(
        pluginName,
        'POST',
        'preview',
        {
          text,
          voiceProfileId: profile?.id,
          voice: useDraftVoice ? draft.voice.trim() : undefined,
          model: !providerEditing ? draft.model.trim() || undefined : undefined,
          format: !providerEditing ? (draft.provider === 'gpt_sovits' ? 'wav' : draft.format) : undefined,
        },
      );
      if (res.ok === false || !res.audioBase64) {
        throw new Error(res.error || '服务未返回音频数据');
      }
      const binary = atob(res.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      setPreviewAudio({
        audio: new Blob([bytes], { type: res.mimeType || 'audio/mpeg' }),
        name: profile?.name ?? (useDraftVoice ? draft.voice : liveVoice?.name ?? '当前音色'),
      });
      const profileId = profile?.id ?? (useDraftVoice ? '' : liveVoice?.id);
      if (profileId) {
        setVoices((prev) => prev.map((item) => item.id === profileId
          ? { ...item, lastPreviewAt: new Date().toISOString() } : item));
      }
      emitToast('试听音频已生成', 'success');
    } catch (err) {
      const message = errorCopy('合成试听失败', '请确认已保存服务地址且音色有效后重试', err);
      setError(message);
      emitToast(message, 'error');
    } finally {
      setPreviewing(false);
    }
  };

  const probPercent = Math.round(draft.triggerProbability * 100);
  const liveProbPercent = Math.round((status?.triggerProbability ?? draft.triggerProbability) * 100);
  const liveMode = status?.mode ?? draft.mode;
  const statusTone = status?.configured ? 'success' : status?.enabled ? 'warning' : 'default';
  const statusLabel = !status?.enabled ? '未启用' : status.configured ? '已就绪' : '缺少服务地址';
  const settings = TTS_PROVIDERS[draft.provider];
  const liveSettings = TTS_PROVIDERS[savedDraft.provider];
  const presets = VOICE_PRESETS.filter((preset) => preset.provider === draft.provider);
  const draftVoice = voices.find((voice) => voice.id === draft.voiceProfileId);

  return (
    <fieldset disabled={saving || loading} data-config-dirty={dirty || saving} className="min-w-0 space-y-4">
      <ExtPageHeader
        icon={<Volume2 className="size-4.5" />}
        title="语音合成"
        description="设置语音服务、管理克隆音色并在线试听"
        actions={
          <>
            {dirty && (
              <Button variant="ghost" size="sm" disabled={saving} onClick={resetDraft}>
                <RotateCcw className="size-3.5" />
                撤销更改
              </Button>
            )}
            <Button variant="outline" size="sm" loading={loading} disabled={saving || voicesLoading} onClick={() => {
              if (dirty && !window.confirm('放弃未保存的语音设置并刷新？')) return;
              void load();
              void loadVoices();
            }}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="brand" size="sm" loading={saving} disabled={!dirty || loading || previewing} onClick={() => void save()}>
              <Save className="size-3.5" />
              保存并生效
            </Button>
          </>
        }
      />

      {requiresRestart && <p role="status">语音合成配置已保存，重启后生效。</p>}
      <ExtError message={error} onRetry={() => { if (!dirty || window.confirm('放弃未保存的语音设置并刷新？')) void load(); }} />

      {loading && !status ? (
        <ExtLoading label="正在读取语音合成配置…" />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <ExtKpi
              label="服务状态"
              value={statusLabel}
              detail={`${liveSettings.label} · ${liveSettings.path}`}
              tone={statusTone}
            />
            <ExtKpi
              label="当前触发模式"
              value={liveMode === 'tool' ? '按需语音' : '自动语音'}
              detail={
                draft.mode !== liveMode
                  ? `${draft.mode === 'tool' ? '按需语音' : '自动语音'}（未保存）`
                  : liveMode === 'tool' ? '由 AI 按需调用' : `触发概率 ${liveProbPercent}%`
              }
              tone={liveMode === 'auto' && liveProbPercent === 0 ? 'warning' : 'info'}
            />
            <ExtKpi
              label="音色与字数上限"
              value={<span className="block truncate" title={liveVoice?.name || status?.voice || undefined}>
                {liveVoice?.name || status?.voice || '—'}
              </span>}
              detail={`${(status?.format || draft.format).toUpperCase()} · 单条最多 ${status?.maxChars ?? draft.maxChars} 字`}
            />
          </div>

          <ExtSection
            title="触发与播报"
            actions={dirty && <Badge variant="warning">待保存</Badge>}
          >
            <div className="flex items-center justify-between gap-3 rounded-xl border border-black/[0.06] bg-zinc-50/70 px-3.5 py-3 dark:border-white/[0.08] dark:bg-white/[0.025]">
              <div className="min-w-0 space-y-0.5">
                <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">启用出站语音合成</div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400">
                  支持 QQ、WebChat 和 Telegram。Telegram 将 Opus 作为语音气泡、MP3 作为音频、WAV 作为附件发送。
                </div>
              </div>
              <Switch
                checked={draft.enabled}
                onCheckedChange={(checked) => update('enabled', checked)}
                aria-label="启用出站语音合成"
              />
            </div>

            <fieldset className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <legend className="mb-2 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">触发模式</legend>
              {MODE_OPTIONS.map(({ value, label, description, Icon }) => (
                <label key={value} className={cn(
                  'flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-3 text-[13px]',
                  'has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-teal-600',
                  draft.mode === value
                    ? 'border-teal-500/40 bg-teal-50/70 dark:border-teal-400/35 dark:bg-teal-400/10'
                    : 'border-black/[0.06] hover:bg-zinc-50 dark:border-white/[0.08] dark:hover:bg-white/[0.025]',
                )}>
                  <Icon className="mt-0.5 size-4 shrink-0 text-teal-600 dark:text-teal-400" aria-hidden="true" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="font-medium text-zinc-900 dark:text-zinc-100">{label}</div>
                    <div className="text-[12px] leading-relaxed text-zinc-600 dark:text-zinc-400">{description}</div>
                    {value === 'tool' && draft.mode === 'tool' && <code className="text-xs text-zinc-500 dark:text-zinc-400">tts_speak</code>}
                  </div>
                  <input
                    type="radio"
                    name="tts-mode"
                    value={value}
                    checked={draft.mode === value}
                    onChange={() => update('mode', value)}
                    aria-label={label}
                    className="mt-0.5 size-4 shrink-0 accent-teal-600"
                  />
                </label>
              ))}
            </fieldset>

            {draft.mode === 'auto' && (
              <div className="space-y-3 rounded-xl border border-black/[0.06] px-3.5 py-3.5 dark:border-white/[0.08]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                    <SlidersHorizontal className="size-3.5 text-teal-600 dark:text-teal-400" />
                    <span>语音触发概率（0% – 100%）</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Input
                      type="number"
                      inputSize="sm"
                      min={0}
                      max={100}
                      step={5}
                      value={probPercent}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isFinite(next)) {
                          update('triggerProbability', Math.max(0, Math.min(100, next)) / 100);
                        }
                      }}
                      aria-label="触发概率百分比"
                      className="w-20 text-right font-mono"
                    />
                    <span className="text-[12px] text-zinc-500">%</span>
                  </div>
                </div>
                <Slider
                  min={0}
                  max={100}
                  step={5}
                  value={probPercent}
                  onValueChange={(value) => update('triggerProbability', value / 100)}
                  aria-label="调整语音触发概率"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  {PROBABILITY_PRESETS.map((preset) => {
                    const active = Math.abs(draft.triggerProbability - preset.value) < 0.005;
                    return (
                      <Button
                        key={preset.label}
                        variant={active ? 'default' : 'outline'}
                        size="xs"
                        onClick={() => update('triggerProbability', preset.value)}
                      >
                        {preset.label}
                      </Button>
                    );
                  })}
                </div>
                <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  设为 100% 时，每条符合条件的回复都会转成语音。较低概率可以减少播报频率和额度消耗。
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-black/[0.06] px-3.5 py-3 dark:border-white/[0.08]">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">同时发送文本与语音</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">关闭后仅发语音条（合成失败时自动退回文字）</div>
                </div>
                <Switch
                  checked={draft.dualOutput}
                  onCheckedChange={(checked) => update('dualOutput', checked)}
                  aria-label="同时发送文本与语音"
                />
              </div>

              <div className="flex items-center justify-between gap-3 rounded-xl border border-black/[0.06] px-3.5 py-3 dark:border-white/[0.08]">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">合成前清理 Markdown 与链接</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400">自动跳过纯代码块，避免朗读符号与网址</div>
                </div>
                <Switch
                  checked={draft.filterMarkdown}
                  onCheckedChange={(checked) => update('filterMarkdown', checked)}
                  aria-label="合成前清理 Markdown 与链接"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>单条语音最大字数（20–2000）</span>
                <Input
                  type="number"
                  min={20}
                  max={2000}
                  step={10}
                  value={draft.maxChars}
                  onChange={(event) => update('maxChars', Number(event.target.value) || 300)}
                  className="font-mono"
                />
              </label>
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>合成超时（毫秒，3000–60000）</span>
                <Input
                  type="number"
                  min={3000}
                  max={60000}
                  step={1000}
                  value={draft.timeoutMs}
                  onChange={(event) => update('timeoutMs', Number(event.target.value) || 15000)}
                  className="font-mono"
                />
              </label>
            </div>
          </ExtSection>

          <ExtSection
            title="语音服务接入"
            description={settings.description}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>服务协议</span>
                <Select
                  value={draft.provider}
                  aria-label="服务协议"
                  onValueChange={(value) => updateProvider(value as TtsProvider)}
                >
                  {Object.entries(TTS_PROVIDERS).map(([value, provider]) => <option key={value} value={value}>{provider.label}</option>)}
                </Select>
              </label>

              {draft.provider === 'gpt_sovits' ? (
                <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                  <span>音频格式</span>
                  <Input readOnly value="WAV" />
                </label>
              ) : (
                <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                  <span>音频格式</span>
                  <Select value={draft.format} aria-label="音频格式" onValueChange={(value) => update('format', value as TtsDraft['format'])}>
                    <option value="mp3">MP3（通用推荐）</option>
                    <option value="wav">WAV（无损）</option>
                    <option value="opus">OPUS（轻量高压缩）</option>
                  </Select>
                </label>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>服务地址（Base URL）</span>
                <Input
                  value={draft.baseUrl}
                  onChange={(event) => update('baseUrl', event.target.value)}
                  placeholder={settings.example}
                  className="font-mono"
                />
              </label>

              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>API 密钥{draft.provider === 'siliconflow' ? '（必填）' : '（按服务要求）'}</span>
                <PasswordInput
                  value={draft.apiKey}
                  onChange={(event) => update('apiKey', event.target.value)}
                  placeholder={keyConfigured && !providerEditing && draft.baseUrl.trim() === savedDraft.baseUrl ? '已保存，留空沿用' : '输入服务密钥'}
                  className="font-mono"
                />
              </label>
            </div>

            {draft.provider === 'gpt_sovits' ? (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                    <span>默认参考语种</span>
                    <TtsLanguageSelect label="默认参考语种" value={draft.promptLang} onChange={(value) => update('promptLang', value)} required />
                  </label>
                  <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                    <span>默认合成语种</span>
                    <TtsLanguageSelect label="默认合成语种" value={draft.textLang} onChange={(value) => update('textLang', value)} required />
                  </label>
                </div>
                <label className="block space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                  <span>参考音频挂载路径（可选）</span>
                  <Input value={draft.remoteAudioRoot} onChange={(event) => update('remoteAudioRoot', event.target.value)}
                    placeholder="例如 /app/tts-voices" maxLength={512} className="font-mono" />
                  <span className="block font-normal leading-relaxed text-zinc-500 dark:text-zinc-400">
                    分开部署时，请将 Kenshio 的音色目录挂载到 GPT-SoVITS 容器，并填写容器内的实际路径。同环境可留空。
                  </span>
                </label>
              </>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {draft.provider !== 'edge_http' && (
                  <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                    <span>模型名称{draft.provider === 'fish_speech' ? '（可选）' : ''}</span>
                    <Input value={draft.model} onChange={(event) => update('model', event.target.value)}
                      placeholder={settings.defaultModel || '留空使用服务默认模型'} maxLength={160} className="font-mono" />
                  </label>
                )}
                <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                  <span>{draft.provider === 'fish_speech' ? '参考音色 ID' : '音色名称或 ID'}</span>
                  <Input value={draftVoice?.localAudioFile && !draftVoice.voiceId ? '' : draft.voice}
                    onChange={(event) => updateVoice(event.target.value)}
                    placeholder={draftVoice?.name || settings.defaultVoice || '输入音色 ID 或从下方音色库选择'}
                    maxLength={512} className="font-mono" />
                </label>
              </div>
            )}

            {presets.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12px] text-zinc-500">常用音色</span>
                {presets.map((preset) => (
                  <Button key={preset.value} variant="ghost" size="xs" onClick={() => updateVoice(preset.value)}>
                    {preset.label}
                  </Button>
                ))}
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-xl border border-black/[0.06] px-3.5 py-3 dark:border-white/[0.08]">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">允许内网 / 本机端点</div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400">
                  连接局域网或本机自建语音克隆网关（如 127.0.0.1 / 192.168.x.x）时需开启
                </div>
              </div>
              <Switch
                checked={draft.allowPrivateEndpoint}
                onCheckedChange={(checked) => update('allowPrivateEndpoint', checked)}
                aria-label="允许内网或本机端点"
              />
            </div>
          </ExtSection>

          <TtsSessionVoices value={draft.sessionVoices} onChange={(next) => update('sessionVoices', next)}
            voices={voices.filter((item) => item.provider === draft.provider)} loading={voicesLoading} />

          <TtsVoiceLibrary
            pluginName={pluginName} provider={savedDraft.provider} providerEditing={providerEditing}
            configured={canPreview} connected={libraryConnected} activeVoiceId={savedDraft.voiceProfileId} activeEnabled={savedDraft.enabled}
            promptLang={savedDraft.promptLang} textLang={savedDraft.textLang} voices={voices} loading={voicesLoading}
            loadingError={voicesError} disabled={loading || saving || !status} previewing={previewing} settingId={settingId}
            onRefresh={loadVoices} onCreated={(voice) => setVoices((prev) => [voice, ...prev])}
            onPreview={(voice) => {
              setPreviewSelection(voice.id);
              previewSection.current?.scrollIntoView({ block: 'nearest' });
              previewSection.current?.focus({ preventScroll: true });
              void runPreview(voice);
            }}
            onActivate={(voice) => { void saveCurrentVoice(voice); }} onClearActive={() => saveCurrentVoice()}
            onRemoved={(voice) => {
              setVoices((prev) => prev.filter((item) => item.id !== voice.id));
              setPreviewSelection((prev) => prev === voice.id ? '' : prev);
            }}
          />

          <div ref={previewSection} tabIndex={-1} aria-label="在线合成试听" className="rounded-2xl focus:outline-none">
            <ExtSection title="在线合成试听" description="使用已保存的服务端点合成音频，仅在此处回放"
              actions={
                <Button variant="brand" size="sm" loading={previewing} disabled={!canPreview || loading || saving}
                  onClick={() => void runPreview()}>
                  <Play className="size-3.5" aria-hidden="true" /> 合成试听
                </Button>
              }>
            {!canPreview && (
              <div className="rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-[12px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                请在上方填写服务地址和所需密钥，保存后即可试听。
              </div>
            )}

            <label className="block space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
              <span>试听音色</span>
              <Select value={previewValue} aria-label="试听音色" onValueChange={setPreviewSelection} searchable>
                <option value="">{liveVoice ? `当前音色 · ${liveVoice.name}` : '当前已保存音色'}</option>
                {manualPreview && <option value="draft">使用页面填写的音色</option>}
                {matchingVoices.map((voice) => <option value={voice.id} key={voice.id}>{voice.name}</option>)}
              </Select>
            </label>

            <Textarea
              rows={3}
              value={previewText}
              onChange={(event) => setPreviewText(event.target.value)}
              placeholder="输入一段测试文本…"
              aria-label="试听文案"
            />

            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-zinc-500 dark:text-zinc-400">
              <div className="flex flex-wrap items-center gap-1.5">
                {SAMPLE_LINES.map((line, index) => (
                  <Button
                    key={index}
                    variant="ghost"
                    size="xs"
                    onClick={() => setPreviewText(line)}
                  >
                    <Sparkles className="size-3" />
                    示例 {index + 1}
                  </Button>
                ))}
              </div>
              <span className={cn('font-mono', previewText.trim().length > savedDraft.maxChars && 'text-red-500')}>
                {previewText.trim().length} / {savedDraft.maxChars} 字
              </span>
            </div>

            {previewAudio && (
              <div className="space-y-1.5 rounded-xl border border-black/[0.06] bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.025]">
                <p className="break-words text-[12px] text-zinc-600 dark:text-zinc-300">合成结果 · {previewAudio.name}</p>
                <TtsAudioPlayer audio={previewAudio.audio} name={`${previewAudio.name}的合成试听`} autoPlay />
              </div>
            )}
            </ExtSection>
          </div>
        </>
      )}
    </fieldset>
  );
}
