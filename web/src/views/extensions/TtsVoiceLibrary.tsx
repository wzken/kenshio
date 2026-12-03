import * as React from 'react';
import { AudioLines, Check, CloudDownload, FileAudio, Play, Plus, Trash2, Upload, X } from 'lucide-react';
import { Badge, Button, Input, Modal, Select, Switch, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { emitToast } from '../../lib/use-toast';
import { authHeaders, cn, errorCopy, resolveExtApiUrl } from '../../lib/utils';
import { ExtError, ExtLoading, ExtSection, fmtTime } from './shared';
import { TTS_LANGUAGES, TTS_PROVIDERS, type TtsProvider, type VoiceProfile } from './tts-options';

const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const AUDIO_EXTENSION = /\.(wav|mp3|ogg|flac|m4a)$/i;
const FIELD = 'grid min-w-0 gap-1.5 text-[12px] font-medium text-zinc-700 dark:text-zinc-300';
const HELP = 'text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400';

export function TtsAudioPlayer({ audio, name, autoPlay = false }: { audio: Blob; name: string; autoPlay?: boolean }) {
  const player = React.useRef<HTMLAudioElement>(null);
  const [failedAudio, setFailedAudio] = React.useState<Blob | null>(null);
  React.useEffect(() => {
    const element = player.current;
    if (!element) return;
    const url = URL.createObjectURL(audio);
    element.src = url;
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    };
  }, [audio]);
  return (
    <div className="min-w-0 space-y-1">
      <audio ref={player} controls autoPlay={autoPlay} preload="metadata" aria-label={name}
        onError={() => setFailedAudio(audio)} className="h-9 w-full max-w-sm rounded-lg" />
      {failedAudio === audio && <p role="status" className={HELP}>浏览器无法播放这段音频，请检查音频格式。</p>}
    </div>
  );
}

export function TtsLanguageSelect({ label, value, onChange, required }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <Select value={value} onValueChange={onChange} aria-label={label}>
      {!required && <option value="">沿用服务设置</option>}
      {TTS_LANGUAGES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      {value && !TTS_LANGUAGES.some(([code]) => code === value) && <option value={value}>{value}</option>}
    </Select>
  );
}

function readReferenceAudio(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result.split(',', 2)[1] : undefined;
      if (value) resolve(value);
      else reject(new Error('请重新选择参考音频'));
    };
    reader.onerror = () => reject(new Error('请重新选择参考音频'));
    reader.readAsDataURL(file);
  });
}

function CreateVoiceModal({ pluginName, provider, connected, promptLangDefault, textLangDefault, onClose, onCreated }: {
  pluginName: string;
  provider: TtsProvider;
  connected: boolean;
  promptLangDefault: string;
  textLangDefault: string;
  onClose: () => void;
  onCreated: (voice: VoiceProfile) => void;
}) {
  const formId = React.useId();
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [name, setName] = React.useState('');
  const [voiceId, setVoiceId] = React.useState('');
  const [promptText, setPromptText] = React.useState('');
  const [promptLang, setPromptLang] = React.useState(provider === 'gpt_sovits' ? promptLangDefault || 'zh' : '');
  const [textLang, setTextLang] = React.useState(textLangDefault || 'zh');
  const [remoteAudioRoot, setRemoteAudioRoot] = React.useState('');
  const [note, setNote] = React.useState('');
  const [keepLocal, setKeepLocal] = React.useState(false);
  const [file, setFile] = React.useState<File | null>(null);
  const [dragging, setDragging] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState('');
  const isGpt = provider === 'gpt_sovits';
  const isSilicon = provider === 'siliconflow';
  const allowUpload = isGpt || isSilicon || provider === 'fish_speech';

  const chooseFile = (files: FileList | null) => {
    if (!files?.length || submitting) return;
    if (files.length > 1) {
      setError('每次只能添加一段参考音频，请选择一个文件。');
      return;
    }
    const next = files[0];
    if (!AUDIO_EXTENSION.test(next.name)) {
      setError('音频格式不受支持，请选择 WAV、MP3、OGG、FLAC 或 M4A。');
      return;
    }
    if (!next.size || next.size > MAX_REFERENCE_BYTES) {
      setError('请选择有内容且不超过 10 MB 的参考音频。');
      return;
    }
    setFile(next);
    setError('');
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    if (!name.trim() || (isGpt && !file) || (!file && !voiceId.trim()) || (file && !promptText.trim())) {
      setError('请填写音色名称，并上传参考音频和对应台词或填写已有音色 ID。');
      return;
    }
    if (file && isSilicon && !connected) {
      setError('请先保存硅基流动服务地址和密钥，再上传参考音频。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const audio = file && {
        fileName: file.name,
        mimeType: file.type || undefined,
        audioBase64: await readReferenceAudio(file),
        promptText: promptText.trim(),
        promptLang: promptLang || undefined,
        ...(isGpt ? { textLang, remoteAudioRoot: remoteAudioRoot.trim() || undefined } : {}),
        ...(isSilicon ? { keepLocal } : {}),
      };
      const result = await extApi<{ ok: true; voice: VoiceProfile }>(pluginName, 'POST', 'voices', {
        name: name.trim(),
        note: note.trim() || undefined,
        ...(audio || { voiceId: voiceId.trim() }),
      });
      onCreated(result.voice);
    } catch (err) {
      setError(errorCopy('添加音色失败', '请检查参考音频和服务设置后重试', err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="添加音色" description={TTS_PROVIDERS[provider].label} preventClose={submitting} footer={
      <>
        <Button variant="outline" size="sm" disabled={submitting} onClick={onClose}>取消</Button>
        <Button type="submit" form={formId} variant="brand" size="sm" loading={submitting}>保存到音色库</Button>
      </>
    }>
      <form id={formId} className="space-y-3 [&_input]:text-base [&_textarea]:text-base sm:[&_input]:text-sm sm:[&_textarea]:text-sm" onSubmit={(event) => void submit(event)}>
        <fieldset disabled={submitting} className="min-w-0 space-y-3">
          <label className={FIELD}>
            <span>音色名称</span>
            <Input required maxLength={80} value={name} placeholder="例如：温和的中文旁白" onChange={(event) => setName(event.target.value)} />
          </label>

          {allowUpload && (
            <div className="space-y-2">
              <input ref={fileInput} type="file" accept=".wav,.mp3,.ogg,.flac,.m4a" hidden onChange={(event) => {
                chooseFile(event.target.files);
                event.target.value = '';
              }} />
              <button type="button" onClick={() => fileInput.current?.click()}
                onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  chooseFile(event.dataTransfer.files);
                }}
                className={cn(
                  'flex w-full flex-col items-center gap-1.5 rounded-xl border border-dashed px-3 py-4 text-center text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600',
                  dragging ? 'border-teal-500 bg-teal-50 dark:bg-teal-950/35'
                    : 'border-zinc-200 bg-zinc-50/70 hover:border-teal-500/50 dark:border-zinc-700 dark:bg-white/[0.025]',
                )}>
                <Upload className="size-4 text-teal-600 dark:text-teal-400" aria-hidden="true" />
                {file ? '点击或拖入文件更换参考音频' : '点击或拖入参考音频'}
                <span className={cn(HELP, 'font-normal')}>WAV、MP3、OGG、FLAC、M4A · 10 MB 以内，建议 3–15 秒清晰人声</span>
              </button>
              {file && (
                <div className="space-y-2 rounded-xl border border-black/[0.06] p-2.5 dark:border-white/[0.08]">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileAudio className="size-4 shrink-0 text-zinc-500" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-[12px]" title={file.name}>{file.name}</span>
                    <span className={cn(HELP, 'shrink-0')}>{(file.size / 1024 / 1024).toFixed(2)} MB</span>
                    <Button type="button" variant="ghost" size="xs" aria-label="移除所选音频" onClick={() => { setFile(null); setError(''); }}>
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                  <TtsAudioPlayer audio={file} name="所选参考音频" />
                </div>
              )}
            </div>
          )}

          {!isGpt && !file && (
            <label className={FIELD}>
              <span>{allowUpload ? '或登记已有音色 ID' : '音色 ID'}</span>
              <Input required={!allowUpload} maxLength={512} value={voiceId} onChange={(event) => setVoiceId(event.target.value)}
                placeholder={isSilicon ? 'speech:…' : provider === 'fish_speech' ? 'Fish 参考音色 ID' : '服务提供的音色 ID'} className="font-mono" />
            </label>
          )}
          {file && (
            <label className={FIELD}>
              <span>参考音频的准确台词</span>
              <Textarea required rows={2} maxLength={2000} value={promptText} onChange={(event) => setPromptText(event.target.value)} />
            </label>
          )}
          {file && !isGpt && (
            <label className={FIELD}>
              <span>参考语种（可选）</span>
              <TtsLanguageSelect label="参考语种" value={promptLang} onChange={setPromptLang} />
            </label>
          )}
          {isGpt && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className={FIELD}>
                  <span>参考语种</span>
                  <TtsLanguageSelect label="参考语种" value={promptLang} onChange={setPromptLang} required />
                </label>
                <label className={FIELD}>
                  <span>合成语种</span>
                  <TtsLanguageSelect label="合成语种" value={textLang} onChange={setTextLang} required />
                </label>
              </div>
              <label className={FIELD}>
                <span>参考音频挂载路径（可选）</span>
                <Input maxLength={512} value={remoteAudioRoot} placeholder="例如 /app/tts-voices" onChange={(event) => setRemoteAudioRoot(event.target.value)} className="font-mono" />
                <span className={cn(HELP, 'font-normal')}>可覆盖服务默认值。分开部署时，填写 GPT-SoVITS 容器内实际挂载音色目录的路径。</span>
              </label>
            </>
          )}
          {isSilicon && file && (
            <label className="flex items-center justify-between gap-3 text-[13px]">
              <span>在本地保留原声以供回放</span>
              <Switch checked={keepLocal} onCheckedChange={setKeepLocal} aria-label="在本地保留原声以供回放" />
            </label>
          )}
          <label className={FIELD}>
            <span>备注（可选）</span>
            <Input maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
        </fieldset>
        <ExtError message={error} />
      </form>
    </Modal>
  );
}

interface VoiceLibraryProps {
  pluginName: string;
  provider: TtsProvider;
  configured: boolean;
  connected: boolean;
  providerEditing: boolean;
  activeVoiceId: string;
  activeEnabled: boolean;
  promptLang: string;
  textLang: string;
  voices: VoiceProfile[];
  loading: boolean;
  loadingError: string;
  disabled: boolean;
  previewing: boolean;
  settingId: string | null;
  onRefresh: (sync?: boolean) => Promise<void>;
  onCreated: (voice: VoiceProfile) => void;
  onPreview: (voice: VoiceProfile) => void;
  onActivate: (voice: VoiceProfile) => void;
  onClearActive: () => Promise<boolean>;
  onRemoved: (voice: VoiceProfile) => void;
}

export function TtsVoiceLibrary({
  pluginName, provider, configured, connected, providerEditing, activeVoiceId, activeEnabled, promptLang, textLang, voices,
  loading, loadingError, disabled, previewing, settingId, onRefresh, onCreated, onPreview, onActivate, onClearActive, onRemoved,
}: VoiceLibraryProps) {
  const [adding, setAdding] = React.useState(false);
  const [deleting, setDeleting] = React.useState<VoiceProfile | null>(null);
  const [deleteRemote, setDeleteRemote] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const [removeError, setRemoveError] = React.useState('');
  const [sampleLoading, setSampleLoading] = React.useState('');
  const [sample, setSample] = React.useState<{ id: string; audio: Blob } | null>(null);

  const loadSample = async (voice: VoiceProfile) => {
    setSampleLoading(voice.id);
    try {
      const response = await fetch(resolveExtApiUrl(pluginName, `voices/${encodeURIComponent(voice.id)}/sample`), {
        headers: authHeaders(),
        cache: 'no-store',
        redirect: 'error',
      });
      if (response.status === 401) window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
      if (!response.ok) throw new Error(response.status === 401 ? '请重新登录' : '原声音频不可用');
      setSample({ id: voice.id, audio: await response.blob() });
    } catch (err) {
      emitToast(errorCopy('无法播放原声', '请刷新音色库后重试', err), 'error');
    } finally {
      setSampleLoading('');
    }
  };

  const removeVoice = async () => {
    if (!deleting || removing) return;
    setRemoving(true);
    setRemoveError('');
    try {
      if (deleting.id === activeVoiceId && !(await onClearActive())) {
        setRemoveError('无法清除当前音色设置，请检查服务配置后重试。');
        return;
      }
      const result = await extApi<{ ok: true; warning?: string }>(pluginName, 'DELETE',
        `voices/${encodeURIComponent(deleting.id)}${deleteRemote ? '?remote=1' : ''}`);
      setSample((previous) => previous?.id === deleting.id ? null : previous);
      onRemoved(deleting);
      setDeleting(null);
      if (result.warning) emitToast(errorCopy('本地音色已删除，云端删除失败', '请到硅基流动检查音色', result.warning), 'info');
      else emitToast('音色已删除', 'success');
    } catch (err) {
      setRemoveError(errorCopy('删除音色失败', '请检查服务设置后重试', err));
    } finally {
      setRemoving(false);
    }
  };

  const canDeleteRemote = deleting?.provider === 'siliconflow' && provider === 'siliconflow' && connected && Boolean(deleting.voiceId);
  const actionsDisabled = disabled || loading || removing;

  return (
    <ExtSection title="语音克隆与音色库"
      description="上传参考音频或登记已有音色。切换到对应的服务协议并保存后，即可设为当前音色或合成试听。"
      actions={
        <>
          {provider === 'siliconflow' && (
            <Button variant="outline" size="sm" disabled={actionsDisabled || !connected || providerEditing} onClick={() => void onRefresh(true)}>
              <CloudDownload className="size-3.5" aria-hidden="true" /> 同步云端音色
            </Button>
          )}
          <Button variant="brand" size="sm" disabled={actionsDisabled || providerEditing} onClick={() => setAdding(true)}>
            <Plus className="size-3.5" aria-hidden="true" /> 添加音色
          </Button>
        </>
      }>
      {providerEditing && <p className={HELP}>请先保存新的服务协议，再添加或启用音色。</p>}
      <ExtError message={loadingError} onRetry={() => void onRefresh()} />
      {loading && !voices.length ? <ExtLoading label="正在读取音色库…" /> : null}
      {!loading && !loadingError && !voices.length && (
        <div className="flex items-center gap-3 rounded-xl border border-dashed border-black/[0.08] px-4 py-5 dark:border-white/[0.1]">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-950/50 dark:text-teal-300">
            <AudioLines className="size-4" aria-hidden="true" />
          </span>
          <div className="space-y-0.5">
            <p className="text-[13px] font-medium">还没有保存的音色</p>
            <p className={HELP}>从「添加音色」开始。</p>
          </div>
        </div>
      )}
      {voices.length > 0 && (
        <ul aria-busy={loading} className="grid gap-2.5 lg:grid-cols-2">
          {voices.map((voice) => {
            const current = voice.id === activeVoiceId;
            const matching = voice.provider === provider;
            return (
              <li key={voice.id} className={cn('min-w-0 space-y-2.5 rounded-xl border p-3.5', current
                ? 'border-teal-500/30 bg-teal-50/50 dark:border-teal-400/25 dark:bg-teal-400/[0.07]'
                : 'border-black/[0.07] dark:border-white/[0.09]')}>
                <div className="flex items-start gap-2.5">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-600 dark:bg-white/[0.07] dark:text-zinc-300">
                    <AudioLines className="size-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h3 className="min-w-0 break-words text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{voice.name}</h3>
                      {current && <Badge variant="success">当前音色</Badge>}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Badge variant="outline">{TTS_PROVIDERS[voice.provider].label}</Badge>
                      {voice.localAudioFile && <Badge variant="outline">本地参考音频</Badge>}
                      {voice.voiceId && <Badge variant="outline">{voice.provider === 'siliconflow' ? '云端 URI' : '音色 ID'}</Badge>}
                    </div>
                  </div>
                </div>

                {voice.promptText && <p className={cn(HELP, 'line-clamp-2 break-words')} title={voice.promptText}>参考台词：{voice.promptText}</p>}
                {voice.note && <p className={cn(HELP, 'line-clamp-2 break-words')} title={voice.note}>备注：{voice.note}</p>}
                {voice.lastPreviewAt && <p className={HELP}>最近试听 · {fmtTime(voice.lastPreviewAt)}</p>}

                <div className="flex flex-wrap items-center gap-1.5 border-t border-black/[0.05] pt-2.5 dark:border-white/[0.08]">
                  <Button variant="outline" size="xs" loading={sampleLoading === voice.id}
                    disabled={!voice.localAudioFile || Boolean(sampleLoading)} onClick={() => void loadSample(voice)}>
                    <Play className="size-3" aria-hidden="true" /> 播放原声
                  </Button>
                  <Button variant="outline" size="xs" disabled={actionsDisabled || !configured || !matching || previewing}
                    onClick={() => onPreview(voice)}>
                    用此音色试听
                  </Button>
                  <Button variant="outline" size="xs" disabled={actionsDisabled || providerEditing || !matching || current}
                    loading={settingId === voice.id} onClick={() => onActivate(voice)}>
                    <Check className="size-3" aria-hidden="true" /> 设为当前音色
                  </Button>
                  <Button variant="ghost" size="xs" disabled={actionsDisabled} onClick={() => {
                    setDeleteRemote(false);
                    setRemoveError('');
                    setDeleting(voice);
                  }}>
                    <Trash2 className="size-3" aria-hidden="true" /> 删除
                  </Button>
                </div>
                {sample?.id === voice.id && <TtsAudioPlayer audio={sample.audio} name={`${voice.name}的参考原声`} autoPlay />}
              </li>
            );
          })}
        </ul>
      )}

      {adding && <CreateVoiceModal pluginName={pluginName} provider={provider} connected={connected}
        promptLangDefault={promptLang} textLangDefault={textLang} onClose={() => setAdding(false)}
        onCreated={(voice) => {
          onCreated(voice);
          setAdding(false);
          emitToast('音色已添加，可在音色库试听', 'success');
        }} />}

      <Modal open={Boolean(deleting)} title="删除音色" onClose={() => setDeleting(null)} preventClose={removing} footer={
        <>
          <Button variant="outline" size="sm" disabled={removing} onClick={() => setDeleting(null)}>取消</Button>
          <Button variant="destructive" size="sm" loading={removing} onClick={() => void removeVoice()}>删除音色</Button>
        </>
      }>
        <div className="space-y-3 text-[13px]">
          <p className="break-words">将删除「{deleting?.name}」的音色记录和保存在本地的参考原声。</p>
          {deleting?.id === activeVoiceId && (
            <p className={HELP}>{activeEnabled ? '这也是当前音色，删除时会停用语音合成。' : '删除时会清除当前音色设置。'}</p>
          )}
          {canDeleteRemote && (
            <label className="flex items-center justify-between gap-3">
              <span>同时删除硅基流动云端音色</span>
              <Switch checked={deleteRemote} onCheckedChange={setDeleteRemote} disabled={removing} aria-label="同时删除硅基流动云端音色" />
            </label>
          )}
          <ExtError message={removeError} />
        </div>
      </Modal>
    </ExtSection>
  );
}
