import * as React from 'react';
import { Search, Check, MessageSquarePlus, Pencil, RefreshCw, Trash2, X } from 'lucide-react';
import { api, cn, errorCopy, formatTimeShort } from '../../lib/utils';
import type { WebChatViewProps } from '../WebChatView';
import type { ChatSession } from './history';

const WEBCHAT = 'ext-webchat';

interface Props {
  sessions: ChatSession[];
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  sessionFilter: string;
  setSessionFilter: (value: string) => void;
  activeId: string;
  total: number;
  loading: boolean;
  loadSessions: (id?: string, offset?: number) => Promise<void>;
  showToast: WebChatViewProps['showToast'];
  newChat: () => void;
  selectSession: (session: ChatSession) => void;
  setPendingDelete: (session: ChatSession) => void;
}

export function SessionList({ sessions, setSessions, sessionFilter, setSessionFilter, activeId, total,
  loading, loadSessions, showToast, newChat, selectSession, setPendingDelete }: Props) {
  const [renamingId, setRenamingId] = React.useState('');
  const [renameDraft, setRenameDraft] = React.useState('');
  const [renaming, setRenaming] = React.useState(false);
  const commitRenameSession = async (sessionId: string) => {
    const title = renameDraft.trim();
    if (!title) {
      setRenamingId('');
      return;
    }
    setRenaming(true);
    try {
      const res = await api<{ ok?: boolean; error?: string }>('PATCH', `/api/ext/${WEBCHAT}/sessions/${encodeURIComponent(sessionId)}`, { title });
      if (res.ok === false) throw new Error(res.error || '重命名失败');
      setSessions((current) => current.map((item) => (item.id === sessionId ? { ...item, title } : item)));
      setRenamingId('');
      showToast('会话标题已更新', 'success');
    } catch (err) {
      showToast(errorCopy('重命名会话失败', '请稍后重试', err), 'error');
    } finally {
      setRenaming(false);
    }
  };

  return (
    <aside className="kenshio-surface flex min-h-0 max-h-[220px] w-full shrink-0 flex-col rounded-[14px] p-3 lg:h-full lg:max-h-none lg:w-[276px]">
      <div className="flex items-center justify-between gap-2 pb-2.5">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-[var(--coss-text)]">对话列表</span>
          <span className="rounded-full bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--coss-muted)]">
            {total}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="rounded-lg p-1.5 text-[var(--coss-muted)] transition-colors hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)] cursor-pointer"
            title="刷新会话"
            onClick={() => void loadSessions()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
          </button>
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[var(--coss-brand)] px-2.5 py-1 text-[12px] font-medium text-[var(--coss-brand-btn-fg)] transition-[background-color,transform] duration-150 hover:bg-[var(--coss-brand-hover)] active:scale-[0.98]"
            title="开启新对话"
            onClick={newChat}
          >
            <MessageSquarePlus className="size-3.5" />
            <span>新对话</span>
          </button>
        </div>
      </div>

      {/* 会话搜索框 */}
      <div className="relative mb-2.5">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
        <input
          type="text"
          value={sessionFilter}
          onChange={(e) => setSessionFilter(e.target.value)}
          placeholder="搜索标题或会话 ID"
          className="h-8 w-full rounded-[10px] border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] pl-8 pr-3 text-[13px] text-[var(--coss-text)] outline-none transition-[border-color,background-color,box-shadow] duration-150 placeholder:text-[var(--coss-muted)]/70 focus:border-[var(--coss-brand)] focus:bg-[var(--coss-input-bg)] focus:ring-2 focus:ring-[var(--coss-ring)]"
        />
      </div>

      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
        {loading && sessions.length === 0 ? (
          <div className="space-y-2 py-2">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-12 animate-pulse rounded-[10px] bg-black/[0.04] dark:bg-white/[0.05]" />
            ))}
          </div>
        ) : sessions.length === 0 ? (
          <div className="rounded-[12px] border border-dashed border-black/[0.1] p-5 text-center text-[12px] leading-relaxed text-zinc-500 dark:border-white/[0.1]">
            {!sessionFilter
              ? '还没有对话记录，在右侧打声招呼即可开始，支持沙箱绘图与文件生成。'
              : '没有匹配的对话记录。'}
          </div>
        ) : (
          sessions.map((session) => {
            const active = session.id === activeId;
            return (
              <div
                key={session.id}
                className={cn(
                  'group relative flex items-center gap-2 rounded-[10px] px-2.5 py-2 text-[13px] transition-colors',
                  active
                    ? 'bg-[var(--coss-brand-soft)] text-[var(--coss-text)]'
                    : 'text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]',
                )}
              >
                {renamingId === session.id ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void commitRenameSession(session.id);
                    }}
                  >
                    <input
                      autoFocus
                      maxLength={80}
                      value={renameDraft}
                      disabled={renaming}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setRenamingId('');
                      }}
                      aria-label="编辑会话标题"
                      className="min-w-0 flex-1 rounded border border-teal-500/50 bg-white px-1.5 py-0.5 text-[12px] text-zinc-900 outline-none dark:bg-zinc-900 dark:text-zinc-100"
                    />
                    <button
                      type="submit"
                      disabled={renaming}
                      aria-label="保存标题"
                      className="rounded p-1 text-teal-600 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-950/40"
                    >
                      <Check className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingId('')}
                      aria-label="取消重命名"
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <X className="size-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    <button type="button" className="min-w-0 flex-1 cursor-pointer text-left" onClick={() => selectSession(session)}>
                      <div className="truncate font-medium">{session.title || '未命名对话'}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-zinc-400">
                        <span>{session.chatType === 'group' ? '模拟群聊' : '私聊'}</span>
                        <span>·</span>
                        <span>{formatTimeShort(session.updatedAt)}</span>
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <button
                        type="button"
                        title="重命名对话"
                        aria-label="重命名对话"
                        className="rounded-md p-1 text-zinc-400 transition-colors hover:bg-black/[0.05] hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
                        onClick={() => {
                          setRenamingId(session.id);
                          setRenameDraft(session.title || '');
                        }}
                      >
                        <Pencil className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        title="删除对话"
                        aria-label="删除对话"
                        className="rounded-md p-1 text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
                        onClick={() => setPendingDelete(session)}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })
        )}
        {sessions.length < total && <button type="button" disabled={loading} className="w-full p-2 text-xs text-[var(--coss-brand-fg)]"
          onClick={() => void loadSessions(undefined, sessions.length)}>加载更多对话</button>}
      </div>
    </aside>
  );
}
