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
import { api, cn, errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection } from './shared';

interface TtsStatus {
  enabled: boolean;
  mode: 'tool' | 'auto';
  provider: 'openai_compatible' | 'edge_http';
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
  provider: 'openai_compatible' | 'edge_http';
  baseUrl: string;
  allowPrivateEndpoint: boolean;
  apiKey: string;
  model: string;
  voice: string;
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
  { label: 'alloy（通用）', value: 'alloy' },
  { label: 'nova（柔和）', value: 'nova' },
  { label: 'shimmer（清亮）', value: 'shimmer' },
  { label: '晓晓（Edge 中文）', value: 'zh-CN-XiaoxiaoNeural' },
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
  const provider = (raw?.provider ?? fallback?.provider) === 'edge_http' ? 'edge_http' : 'openai_compatible';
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
    apiKey: typeof raw?.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw?.model === 'string' && raw.model.trim() ? raw.model : (fallback?.model || 'tts-1'),
    voice: typeof raw?.voice === 'string' && raw.voice.trim() ? raw.voice : (fallback?.voice || 'alloy'),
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
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');

  const [previewText, setPreviewText] = React.useState<string>(SAMPLE_LINES[0]);
  const [previewing, setPreviewing] = React.useState(false);
  const [audioUrl, setAudioUrl] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [statusData, configData] = await Promise.all([
        extApi<TtsStatus>(pluginName, 'GET', 'status'),
        api<{ data?: Record<string, unknown> }>('GET', `/api/configs/${encodeURIComponent(`plugin:${pluginName}`)}`).catch(() => ({
          data: undefined,
        })),
      ]);
      const nextDraft = toDraft(configData.data, statusData);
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
  }, [pluginName]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  const update = <K extends keyof TtsDraft>(key: K, value: TtsDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  };

  const resetDraft = () => {
    setDraft(savedDraft);
    setDirty(false);
  };

  const save = async () => {
    const trimmedBase = draft.baseUrl.trim();
    if (draft.enabled && !trimmedBase) {
      setError('启用出站语音合成前，请先填写服务地址。');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: TtsDraft = {
        ...draft,
        baseUrl: trimmedBase,
        model: draft.model.trim() || 'tts-1',
        voice: draft.voice.trim() || 'alloy',
        triggerProbability: Math.round(Math.max(0, Math.min(1, draft.triggerProbability)) * 100) / 100,
        maxChars: Math.round(Math.max(20, Math.min(2000, draft.maxChars || 300))),
        timeoutMs: Math.round(Math.max(3000, Math.min(60000, draft.timeoutMs || 15000))),
      };
      await api('PUT', `/api/configs/${encodeURIComponent(`plugin:${pluginName}`)}`, { data: payload });
      emitToast('语音合成配置已保存并即时生效', 'success');
      await load();
    } catch (err) {
      const message = errorCopy('保存语音合成配置失败', '请检查服务地址与参数后重试', err);
      setError(message);
      emitToast(message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const runPreview = async () => {
    const text = previewText.trim();
    if (!text) {
      emitToast('请输入试听文案后再合成', 'error');
      return;
    }
    setPreviewing(true);
    try {
      const res = await extApi<{ ok?: boolean; audioBase64?: string; mimeType?: string; error?: string }>(
        pluginName,
        'POST',
        'preview',
        {
          text,
          voice: draft.voice.trim() || undefined,
          model: draft.model.trim() || undefined,
          format: draft.format,
        },
      );
      if (res.ok === false || !res.audioBase64) {
        throw new Error(res.error || '服务未返回音频数据');
      }
      const binary = atob(res.audioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const nextUrl = URL.createObjectURL(new Blob([bytes], { type: res.mimeType || 'audio/mpeg' }));
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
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

  return (
    <>
      <ExtPageHeader
        icon={<Volume2 className="size-4.5" />}
        title="语音合成"
        description="设置语音的发送方式、接入端点和音色，或在这里试听"
        actions={
          <>
            {dirty && (
              <Button variant="ghost" size="sm" disabled={saving} onClick={resetDraft}>
                <RotateCcw className="size-3.5" />
                撤销更改
              </Button>
            )}
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="brand" size="sm" loading={saving} disabled={!dirty && !saving} onClick={() => void save()}>
              <Save className="size-3.5" />
              保存并生效
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={() => void load()} />

      {loading && !status ? (
        <ExtLoading label="正在读取语音合成配置…" />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <ExtKpi
              label="服务状态"
              value={statusLabel}
              detail={draft.provider === 'edge_http' ? 'Edge 语音网关 /tts' : 'OpenAI 兼容 /audio/speech'}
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
              value={status?.voice || draft.voice || '—'}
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
                  将合成的语音发送到 QQ 或 WebChat。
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
            title="语音克隆音色与接入端点"
            description="兼容 OpenAI 协议的语音克隆服务（CosyVoice / Fish Speech / GPT-SoVITS 网关）可直接填写自定义音色 ID"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>服务协议</span>
                <Select
                  value={draft.provider}
                  onChange={(event) =>
                    update('provider', event.target.value === 'edge_http' ? 'edge_http' : 'openai_compatible')
                  }
                >
                  <option value="openai_compatible">OpenAI 兼容（/audio/speech）</option>
                  <option value="edge_http">Edge 语音网关（/tts）</option>
                </Select>
              </label>

              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>音频格式</span>
                <Select
                  value={draft.format}
                  onChange={(event) => {
                    const next = event.target.value;
                    update('format', next === 'wav' || next === 'opus' ? next : 'mp3');
                  }}
                >
                  <option value="mp3">MP3（通用推荐）</option>
                  <option value="wav">WAV（无损）</option>
                  <option value="opus">OPUS（轻量高压缩）</option>
                </Select>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>服务地址（Base URL）</span>
                <Input
                  value={draft.baseUrl}
                  onChange={(event) => update('baseUrl', event.target.value)}
                  placeholder="https://api.example.com/v1 或 http://127.0.0.1:8080"
                  className="font-mono"
                />
              </label>

              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>API 密钥（留空或保持占位即沿用旧密钥）</span>
                <PasswordInput
                  value={draft.apiKey}
                  onChange={(event) => update('apiKey', event.target.value)}
                  placeholder="不需要鉴权可留空"
                  className="font-mono"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>模型名称</span>
                <Input
                  value={draft.model}
                  onChange={(event) => update('model', event.target.value)}
                  placeholder="tts-1 / FunAudioLLM/CosyVoice2-0.5B"
                  className="font-mono"
                />
              </label>

              <label className="space-y-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300">
                <span>音色 / 语音克隆参考音色 ID</span>
                <Input
                  value={draft.voice}
                  onChange={(event) => update('voice', event.target.value)}
                  placeholder="alloy 或自定义克隆音色 URI / ID"
                  className="font-mono"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] text-zinc-400">常用音色：</span>
              {VOICE_PRESETS.map((preset) => (
                <Button
                  key={preset.value}
                  variant="ghost"
                  size="xs"
                  onClick={() => update('voice', preset.value)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>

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

          <ExtSection
            title="在线合成试听"
            description="使用当前已保存的端点与页面所选音色即时试听，不发往聊天群"
            actions={
              <Button
                variant="brand"
                size="sm"
                loading={previewing}
                disabled={!status?.configured}
                onClick={() => void runPreview()}
              >
                <Play className="size-3.5" />
                合成试听
              </Button>
            }
          >
            {!status?.configured && (
              <div className="rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-[12px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                请先在上方开启语音合成、填写服务地址并点击「保存并生效」，保存后即可试听。
              </div>
            )}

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
              <span className={cn('font-mono', previewText.trim().length > draft.maxChars && 'text-red-500')}>
                {previewText.trim().length} / {draft.maxChars} 字
              </span>
            </div>

            {audioUrl && (
              <div className="rounded-xl border border-black/[0.06] bg-zinc-50/70 p-3 dark:border-white/[0.08] dark:bg-white/[0.025]">
                <audio controls autoPlay src={audioUrl} className="h-9 w-full max-w-md rounded-lg" />
              </div>
            )}
          </ExtSection>
        </>
      )}
    </>
  );
}
