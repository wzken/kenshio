import { ArrowDownToLine, FileCode2, FileSpreadsheet, FileText, Image as ImageIcon, Loader2, PanelRightOpen } from 'lucide-react';
import * as React from 'react';
import { authHeaders, cn } from '../../lib/utils';
import type { ChatMessage, ChatFile } from './history';
import type { DeliveryVersion } from './deliveries';

export function downloadKey(sessionId: string, cursor: number, version: DeliveryVersion) {
  return JSON.stringify([sessionId, cursor, version.path, version.sha256]);
}

export function fileNameOf(file: ChatFile): string {
  if (file.name) return file.name;
  const raw = file.file || file.url || 'download';
  return raw.split('/').pop()?.split('?')[0] || 'download';
}

function fileExtOf(name: string): string {
  const m = name.match(/\.([a-zA-Z0-9]{1,8})$/);
  return m ? m[1].toUpperCase() : 'FILE';
}

function isImage(file: ChatFile): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(fileNameOf(file));
}

interface Props {
  activeId: string;
  message: ChatMessage;
  setPreviewImage: (src: string) => void;
  downloadFile: (file: ChatFile, message: ChatMessage) => Promise<void>;
  downloading: ReadonlySet<string>;
  openArtifact: (id: string) => void;
  continueEditing: (version: DeliveryVersion, cursor: number) => void;
}

function Speech({ src, cursor }: { src: string; cursor: number }) {
  const [url, setUrl] = React.useState('');
  const [status, setStatus] = React.useState('加载语音');
  const controller = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => {
    controller.current?.abort();
    if (url) URL.revokeObjectURL(url);
  }, [url]);

  async function load() {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setStatus('加载中…');
    try {
      const response = await fetch(`${src}&cursor=${cursor}`, {
        headers: authHeaders(), signal: request.signal, redirect: 'error',
      });
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (!request.signal.aborted) setUrl(URL.createObjectURL(blob));
    } catch {
      if (!request.signal.aborted) setStatus('语音不可用，点击重试');
    } finally {
      controller.current = null;
    }
  }

  return url ? <audio controls src={url} className="h-9 max-w-full" /> : (
    <button className="rounded-lg bg-[var(--coss-surface-subtle)] px-3 py-2 text-xs text-[var(--coss-brand-fg)]" type="button" onClick={() => void load()}>{status}</button>
  );
}

export function MessageAttachments({ activeId, message, setPreviewImage, downloadFile, downloading, openArtifact, continueEditing }: Props) {
  return (
    <>
      {/* 语音消息（TTS 出站语音或用户语音附件） */}
      {message.audios && message.audios.length > 0 && (
        <div className={cn('flex flex-wrap gap-2', message.role === 'user' && 'justify-end')}>
          {message.audios.map((src, audioIndex) => {
            if (src.startsWith('/api/ext/ext-webchat/audio?')) {
              if (!src.startsWith(`/api/ext/ext-webchat/audio?sessionId=${encodeURIComponent(activeId)}&name=`)) return null;
              return <Speech key={src} src={src} cursor={message.cursor} />;
            }
            return <audio key={audioIndex} controls preload="none" src={src} className="h-9 max-w-full" />;
          })}
        </div>
      )}

      {/* 图片产物（支持点击放大预览） */}
      {message.images && message.images.length > 0 && (
        <div className={cn('flex flex-wrap gap-2', message.role === 'user' && 'justify-end')}>
          {message.images.map((src, imageIndex) => (
            <button
              key={`${src.slice(0, 24)}-${imageIndex}`}
              type="button"
              onClick={() => setPreviewImage(src)}
              className="group/img relative overflow-hidden rounded-xl border border-zinc-200 bg-zinc-50 transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:border-teal-400/70 hover:shadow-md dark:border-zinc-800 dark:bg-zinc-900"
              title="点击放大查看图片"
            >
              <img src={src} alt="聊天图片" className="max-h-64 max-w-full object-contain" />
            </button>
          ))}
        </div>
      )}

      {/* 工作区产物文件下载卡 */}
      {message.files && message.files.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {message.files.map((file, fileIndex) => {
            const name = fileNameOf(file);
            const ext = fileExtOf(name);
            const Icon = isImage(file)
              ? ImageIcon
              : /\.(xlsx?|csv)$/i.test(name)
                ? FileSpreadsheet
                : /\.(py|js|ts|json|html|css)$/i.test(name)
                  ? FileCode2
                  : FileText;
            const version = message.versions?.find(item => item.path === file.file);
            const downloadable = Boolean(file.file ? version : file.url);
            const busy = !!version && downloading.has(downloadKey(activeId, message.cursor, version));
            return (
              <button
                key={`${name}-${fileIndex}`}
                type="button"
                disabled={!downloadable || busy}
                aria-busy={busy}
                onClick={() => void downloadFile(file, message)}
                className="flex items-center gap-3 rounded-xl border border-zinc-200/90 bg-white px-3 py-2.5 text-left text-[13px] text-zinc-700 shadow-2xs transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:border-teal-400/70 hover:bg-teal-50/40 dark:border-zinc-800 dark:bg-zinc-950/90 dark:text-zinc-200 dark:hover:border-teal-500/50 dark:hover:bg-teal-950/25"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300">
                  <Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-zinc-900 dark:text-zinc-100">{name}</span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-zinc-400">
                    <span className="rounded bg-zinc-100 px-1 py-0.2 font-mono font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      {ext}
                    </span>
                    <span>
                      {downloadable
                        ? version ? `${busy ? '正在准备下载…' : '下载此版'} · ${version.sha256.slice(0, 8)}` : '打开外部链接'
                        : message.role === 'user' ? '随消息提交的附件' : '无版本记录，无法核实原件'}
                    </span>
                  </span>
                </span>
                {busy ? (
                  <Loader2 className="size-4 shrink-0 animate-spin text-teal-600" />
                ) : downloadable ? (
                  <ArrowDownToLine className="size-4 shrink-0 text-zinc-400" />
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {/* P4.1 显式交稿：点击打开右侧单栏产物抽屉 */}
      {message.deliverables && message.deliverables.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {message.deliverables.map((deliverable, deliverableIndex) => {
            const version = message.versions?.find(item => item.path === deliverable.path);
            const name =
              deliverable.title ||
              deliverable.path.split(/[\\/]/).pop() ||
              '未命名产物';
            const Icon =
              deliverable.kind === 'image'
                ? ImageIcon
                : deliverable.kind === 'table'
                  ? FileSpreadsheet
                  : deliverable.kind === 'code'
                    ? FileCode2
                    : FileText;
            return (
              <button
                key={`${deliverable.path}-${deliverableIndex}`}
                type="button"
                disabled={!version}
                onClick={() => openArtifact(`${message.atomId}-deliverable-${deliverableIndex}`)}
                className="flex items-center gap-3 rounded-xl border border-teal-200/70 bg-teal-50/40 px-3 py-2.5 text-left text-[13px] text-zinc-700 shadow-2xs transition-colors hover:border-teal-400/70 hover:bg-teal-50 dark:border-teal-900/60 dark:bg-teal-950/20 dark:text-zinc-200 dark:hover:border-teal-500/50 dark:hover:bg-teal-950/35"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-teal-600/10 text-teal-700 dark:bg-teal-400/10 dark:text-teal-300">
                  <Icon className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-zinc-900 dark:text-zinc-100">
                    {name}
                  </span>
                  <span className="mt-0.5 block truncate text-[12px] text-zinc-400">
                    {version ? `预览此版 · ${version.sha256.slice(0, 8)}` : '无版本记录，无法核实原件'}
                  </span>
                </span>
                <PanelRightOpen className="size-4 shrink-0 text-teal-600 dark:text-teal-300" />
              </button>
            );
          })}
        </div>
      )}
      {message.role === 'assistant' && !message.snapshot && message.versions?.map(version =>
        !version.path.startsWith('data/cache/tool-spill/') && /\.(csv|xlsx|pdf|txt|md|json|html)$/i.test(version.path)
          && version.bytes > 0 && version.bytes <= 20 * 1024 * 1024 && (
          <button type="button" key={version.path} className="block max-w-full truncate text-xs text-[var(--coss-brand-fg)] hover:underline"
            title="把交付时的版本加到输入框，发送时重新核实，不覆盖现有文件"
            onClick={() => continueEditing(version, message.cursor)}>
            继续编辑此版 · {version.path.split('/').pop()} · {version.sha256.slice(0, 8)}
          </button>
        ))}
    </>
  );
}
