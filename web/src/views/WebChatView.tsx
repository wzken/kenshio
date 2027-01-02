import { SessionList } from './webchat/SessionList';
import { MessageAttachments, downloadKey, fileNameOf } from './webchat/MessageAttachments';
import { useRecording } from './webchat/useRecording';
import { hasAnchor, mergeSavedMessages, useHistory, type ChatMessage, type ChatSession, type ChatFile } from './webchat/history';
import { HistorySearch } from './webchat/HistorySearch';
import { RunDetails } from './webchat/RunDetails';
import { matchesReceipt, reconcile, type Receipt, type SendAttempt } from './webchat/receipts';
import { downloadDelivery, type DeliveryRef, type DeliveryVersion } from './webchat/deliveries';
import * as React from 'react';
import {
  ArrowDown,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  FileText,
  Loader2,
  Mic,
  PanelRightOpen,
  Paperclip,
  Quote,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Terminal,
  User,
  Users,
  X,
} from 'lucide-react';
import { Modal } from '../components/ui/coss';
import { ArtifactDrawer, type ArtifactItem } from '../components/ArtifactDrawer';
import { MarkdownText } from '../components/Markdown';
import { api, authHeaders, cn, errorCopy } from '../lib/utils';
import type { ApprovalDecisionResult, PendingApproval } from '../types';

type PendingUpload = {
  name: string;
  size: number;
} & ({ dataUrl: string } | { delivery: DeliveryRef });

const DATA_FILE_ACCEPT = '.csv,.xlsx,.pdf,.txt,.md,.json';
const DATA_FILE_EXTS = new Set(['.csv', '.xlsx', '.pdf', '.txt', '.md', '.json']);
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PENDING_TOTAL_BYTES = 24 * 1024 * 1024;
// /send 的限制作用于完整 JSON 请求体，和附件解码后的配额不同。
const MAX_SEND_BODY_BYTES = 32 * 1024 * 1024;
const OVERSIZE_NOTICE = '消息未发出，草稿已保留。';
interface ChatDefaults {
  defaultMode?: string;
  senderId?: string;
}

interface StreamingState {
  text: string;
  reasoning: string;
  tools: string[];
}

type WebChatPanel = 'artifacts' | 'plugin' | null;

const EMPTY_STREAM: StreamingState = { text: '', reasoning: '', tools: [] };

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer = 0;
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = window.setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function waitForReadyOrAbort(
  ready: Promise<boolean>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer = 0;
    function finish(value: boolean) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }
    function onAbort() {
      finish(false);
    }
    if (signal.aborted) {
      finish(false);
      return;
    }
    timer = window.setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    void ready.then(finish);
  });
}

export interface WebChatViewProps {
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
  chatPrefix: string;
  groupWakePrefixRequired: boolean;
  privateWakePrefixRequired: boolean;
  onNavigate?: (nav: string, subTab: string) => void;
  authDisabled?: boolean;
  approvals?: PendingApproval[];
  decidingApprovalId?: string | null;
  onDecideApproval?: (requestId: string, allow: boolean) => Promise<ApprovalDecisionResult | undefined>;
  onRefreshApprovals?: () => void;
}

const WEBCHAT = 'ext-webchat';
const SANDBOX_HINTS = ['画图', '图表', 'python', '运行代码', '分析表格', '生成pdf', '生成excel', '沙箱', '脚本'];

const STARTER_PROMPTS = [
  {
    title: '绘制数据图表',
    prompt: '用 Python 画一张 1-6 月销量折线图，并导出高清图片发给我',
    tag: '沙箱绘图',
  },
  {
    title: '生成表格文件',
    prompt: '帮我整理一份包含 5 个项目的月度进度表并生成 Excel 文件',
    tag: '文件回传',
  },
  {
    title: '回顾对话记忆',
    prompt: '回顾一下你目前记住的关于我的信息和偏好有哪些？',
    tag: '长期记忆',
  },
  {
    title: '探索可用能力',
    prompt: '介绍一下你现在连接了哪些实用工具和扩展能力吧',
    tag: '能力导览',
  },
];

function ReasoningAccordion({ reasoning }: { reasoning: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-zinc-200/80 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-900/50">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium text-zinc-500 transition-colors hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        <Brain className="size-3 text-teal-500" />
        <span>思考过程</span>
        <span className="ml-auto">
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
      </button>
      {open && (
        <div className="border-t border-zinc-200/70 px-3 py-2 text-[12px] leading-relaxed text-zinc-500 whitespace-pre-wrap dark:border-zinc-800 dark:text-zinc-400">
          {reasoning}
        </div>
      )}
    </div>
  );
}

export function WebChatView({
  showToast,
  chatPrefix,
  groupWakePrefixRequired,
  privateWakePrefixRequired,
  onNavigate,
  authDisabled = false,
  approvals,
  decidingApprovalId,
  onDecideApproval,
  onRefreshApprovals,
}: WebChatViewProps) {
  const [sessions, setSessions] = React.useState<ChatSession[]>([]);
  const [sessionFilter, setSessionFilter] = React.useState('');
  const [activeId, setActiveId] = React.useState('');
  const [total, setTotal] = React.useState(0);
  const [branching, setBranching] = React.useState(false);
  const filterRef = React.useRef('');
  const [newChatMode, setNewChatMode] = React.useState<'private' | 'group'>('private');

  const [draft, setDraft] = React.useState('');
  const [pendingFiles, setPendingFiles] = React.useState<PendingUpload[]>([]);
  const [readingFiles, setReadingFiles] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [sending, setSending] = React.useState(false);
  const [aborting, setAborting] = React.useState(false);
  const [sendingSandbox, setSendingSandbox] = React.useState(false);
  const [startedAt, setStartedAt] = React.useState(0);
  const [elapsed, setElapsed] = React.useState(0);
  const [downloading, setDownloading] = React.useState(() => new Set<string>());
  const [copiedMsgIdx, setCopiedMsgIdx] = React.useState<number | null>(null);
  const [previewImage, setPreviewImage] = React.useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<ChatSession | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [streaming, setStreaming] = React.useState<StreamingState>(EMPTY_STREAM);
  const [activePanel, setActivePanel] = React.useState<WebChatPanel>(null);
  const [artifactId, setArtifactId] = React.useState('');
  const [drawerWidth, setDrawerWidth] = React.useState(420);
  const [quotedMessage, setQuotedMessage] = React.useState<ChatMessage | null>(null);
  const [showScrollBottom, setShowScrollBottom] = React.useState(false);
  const [dragActive, setDragActive] = React.useState(false);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const endRef = React.useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = React.useRef(true);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const activeIdRef = React.useRef('');
  const provisionalIdRef = React.useRef('');
  const autoSelectSessionRef = React.useRef(true);
  const choseNewChatModeRef = React.useRef(false);
  const sessionLoadRef = React.useRef(0);
  const sseAbortRef = React.useRef<AbortController | null>(null);
  const sseSessionRef = React.useRef('');
  const sseReadyRef = React.useRef<Promise<boolean> | null>(null);
  const artifactCountRef = React.useRef(0);
  const sendInFlightRef = React.useRef(new Set<string>());
  // SSE 结束只释放生成状态；HTTP 回执和核对仍按会话保留独立发送锁。
  const [inFlight, setInFlight] = React.useState(() => new Set<string>());
  const waitingReceipt = !sending && inFlight.has(activeId);
  const pendingRef = React.useRef<SendAttempt | null>(null);
  const [unconfirmed, setUnconfirmed] = React.useState(false);
  const [uncertain, setUncertain] = React.useState(false);
  const streamSeqRef = React.useRef(0);
  const streamTurnRef = React.useRef('');
  const { recording, transcribing, startRecording, stopRecording, cancelRecording } =
    useRecording(activeId, activeIdRef, textareaRef, setDraft, showToast, authDisabled, sending);
  const { messages, setMessages, loadHistory, clearHistory, earlier, busy, error: historyError, focus, returnToLive } =
    useHistory(listRef, pinnedToBottomRef, activeIdRef);

  const unlock = React.useCallback(() => {
    pendingRef.current = null;
    setUnconfirmed(false);
    setUncertain(false);
  }, []);

  const acknowledge = React.useCallback((id: string, message: ChatMessage) => {
    const attempt = pendingRef.current;
    if (!attempt || activeIdRef.current !== id || !matchesReceipt(attempt, id, message)) return;
    if (provisionalIdRef.current === id) provisionalIdRef.current = '';
    unlock();
    setDraft(current => current.trim() === attempt.text ? '' : current);
    setPendingFiles([]);
    setQuotedMessage(null);
  }, [unlock]);

  React.useEffect(() => {
    if (!unconfirmed) return;
    for (const message of messages) acknowledge(activeId, message);
  }, [unconfirmed, messages, acknowledge, activeId]);

  const activate = React.useCallback((sessionId: string) => {
    autoSelectSessionRef.current = false;
    if (activeIdRef.current !== sessionId) clearHistory();
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
  }, [clearHistory]);

  const loadSessions = React.useCallback(async (selectId?: string, offset = 0, filterOnly = false) => {
    const request = ++sessionLoadRef.current;
    if (authDisabled) {
      setSessions([]);
      activate('');
      autoSelectSessionRef.current = true;
      clearHistory();
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const data = await api<{ sessions: ChatSession[]; total: number; defaults?: ChatDefaults }>(
        'GET',
        `/api/ext/${WEBCHAT}/sessions?limit=100&offset=${offset}&q=${encodeURIComponent(filterRef.current)}`,
      );
      if (request !== sessionLoadRef.current) return;
      const next = data.sessions;
      if (!Array.isArray(next) || next.some((item) => !item.id || 'messages' in item)) throw new Error('会话列表格式无效');
      setTotal(data.total);
      setSessions((old) => {
        if (!offset && !selectId) return next;
        const combined = offset ? [...old, ...next] : [...next, ...old.filter((item) => !next.some((row) => row.id === item.id))];
        return [...new Map(combined.map((item) => [item.id, item])).values()].slice(0, data.total);
      });
      if (data.defaults) {
        if (!choseNewChatModeRef.current && (data.defaults.defaultMode === 'group' || data.defaults.defaultMode === 'private')) {
          setNewChatMode(data.defaults.defaultMode);
        }
      }
      if (filterOnly || offset || (selectId && activeIdRef.current !== selectId)) return;
      const target = activeIdRef.current || (autoSelectSessionRef.current ? next[0]?.id : undefined);
      if (target) {
        activate(target);
        if (provisionalIdRef.current === target) {
          // SSE ready 也可能只是从首次连接超时恢复，并不代表用户消息已创建会话。
          if (!next.some(item => item.id === target)) return;
          provisionalIdRef.current = '';
        }
        void loadHistory(target);
      }
    } catch (err) {
      if (request === sessionLoadRef.current) {
        showToast(errorCopy('读取 WebChat 会话失败', '请刷新页面后重试', err), 'error');
      }
    } finally {
      if (request === sessionLoadRef.current) setLoading(false);
    }
  }, [activate, authDisabled, clearHistory, loadHistory, showToast]);

  React.useEffect(() => {
    if (sessionFilter === filterRef.current) return;
    const timer = window.setTimeout(() => {
      filterRef.current = sessionFilter;
      void loadSessions(undefined, 0, true);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [sessionFilter, loadSessions]);

  const closeSse = React.useCallback(() => {
    sseAbortRef.current?.abort();
    sseAbortRef.current = null;
    sseSessionRef.current = '';
    sseReadyRef.current = null;
  }, []);

  /**
   * WebChat SSE：fetch + auth header（EventSource 无法携带 X-Kenshio-Token）。
   * ready 解析为 true 后才允许发消息，确保 delta 不会先于订阅到达。
   */
  const connectSse = React.useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (!sessionId) return false;
      const existing = sseAbortRef.current;
      if (sseSessionRef.current === sessionId && existing && !existing.signal.aborted && sseReadyRef.current) {
        return waitForReadyOrAbort(sseReadyRef.current, existing.signal, 2500);
      }
      closeSse();
      const ac = new AbortController();
      sseAbortRef.current = ac;
      sseSessionRef.current = sessionId;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let resolveReady: (ready: boolean) => void = () => {};
      let isReady = false;
      const resetReady = () => {
        isReady = false;
        const ready = new Promise<boolean>((resolve) => {
          resolveReady = resolve;
        });
        sseReadyRef.current = ready;
        return ready;
      };
      const ready = resetReady();
      let reconnectAttempt = 0;

      const handleEvent = (event: string, data: unknown) => {
        if (sseAbortRef.current !== ac || activeIdRef.current !== sessionId) return;
        if (event === 'ready') {
          reconnectAttempt = 0;
          isReady = true;
          resolveReady(true);
          // The turn may finish between the last history read and this connection becoming ready.
          void loadSessions(sessionId);
          return;
        }
        if (event === 'resume' || event === 'state') {
          const payload = data as {
            sessionId?: unknown;
            active?: unknown;
            turnId?: unknown;
            startedAt?: unknown;
            elapsedMs?: unknown;
            text?: unknown;
            reasoning?: unknown;
            tools?: unknown;
            seq?: unknown;
          } | null;
          if (payload?.sessionId !== sessionId) return;
          if (payload.active === false) {
            if (streamSeqRef.current > 0 || Boolean(streamTurnRef.current)) {
              streamSeqRef.current = 0;
              streamTurnRef.current = '';
              setSendingSandbox(false);
              setStreaming(EMPTY_STREAM);
            }
            if (sendInFlightRef.current.has(sessionId) && pendingRef.current?.sessionId === sessionId) return;
            setSending(false);
            setSendingSandbox(false);
            return;
          }
          const resumedElapsedMs = typeof payload.elapsedMs === 'number' && Number.isFinite(payload.elapsedMs)
            ? Math.max(0, payload.elapsedMs)
            : undefined;
          const startedAt = resumedElapsedMs !== undefined
            ? Date.now() - resumedElapsedMs
            : typeof payload.startedAt === 'number' && Number.isFinite(payload.startedAt)
              ? payload.startedAt
              : Date.now();
          streamTurnRef.current = typeof payload.turnId === 'string' ? payload.turnId : '';
          streamSeqRef.current = typeof payload.seq === 'number' && Number.isFinite(payload.seq)
            ? Math.max(0, payload.seq)
            : 0;
          setStreaming({
            text: typeof payload.text === 'string' ? payload.text : '',
            reasoning: typeof payload.reasoning === 'string' ? payload.reasoning : '',
            tools: Array.isArray(payload.tools)
              ? payload.tools.filter((tool): tool is string => typeof tool === 'string')
              : [],
          });
          setSending(true);
          setSendingSandbox(false);
          setStartedAt(startedAt);
          setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
          return;
        }
        if (event === 'delta') {
          const payload = data as { text?: unknown; seq?: unknown; turnId?: unknown } | null;
          const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
          if (turnId && streamTurnRef.current && turnId !== streamTurnRef.current) return;
          const seq = typeof payload?.seq === 'number' && Number.isFinite(payload.seq) ? payload.seq : 0;
          if (seq > 0) {
            if (seq <= streamSeqRef.current) return;
            streamSeqRef.current = seq;
          }
          if (turnId) streamTurnRef.current = turnId;
          const text = typeof payload?.text === 'string' ? payload.text : '';
          if (text) setStreaming((current) => ({ ...current, text: current.text + text }));
          return;
        }
        if (event === 'reasoning') {
          const payload = data as { text?: unknown; seq?: unknown; turnId?: unknown } | null;
          const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
          if (turnId && streamTurnRef.current && turnId !== streamTurnRef.current) return;
          const seq = typeof payload?.seq === 'number' && Number.isFinite(payload.seq) ? payload.seq : 0;
          if (seq > 0) {
            if (seq <= streamSeqRef.current) return;
            streamSeqRef.current = seq;
          }
          if (turnId) streamTurnRef.current = turnId;
          const text = typeof payload?.text === 'string' ? payload.text : '';
          if (text) setStreaming((current) => ({ ...current, reasoning: current.reasoning + text }));
          return;
        }
        if (event === 'tool_start' || event === 'tool_end') {
          const payload = data as { tool?: unknown; seq?: unknown; turnId?: unknown } | null;
          const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
          if (turnId && streamTurnRef.current && turnId !== streamTurnRef.current) return;
          const seq = typeof payload?.seq === 'number' && Number.isFinite(payload.seq) ? payload.seq : 0;
          if (seq > 0) {
            if (seq <= streamSeqRef.current) return;
            streamSeqRef.current = seq;
          }
          if (turnId) streamTurnRef.current = turnId;
          const tool = typeof payload?.tool === 'string' ? payload.tool.trim() : '';
          if (tool) {
            setStreaming((current) => ({
              ...current,
              tools: [...current.tools, event === 'tool_end' ? `${tool} · 调用结束` : tool],
            }));
          }
          return;
        }
        if (event === 'message_saved') {
          const payload = data as { sessionId?: string; turnId?: string; message?: ChatMessage } | null;
          const saved = payload?.message;
          if (payload?.sessionId !== sessionId || !saved || !hasAnchor(saved)) return;
          if (provisionalIdRef.current === sessionId) provisionalIdRef.current = '';
          acknowledge(sessionId, saved);
          setMessages((current) => mergeSavedMessages(current, [saved]));
          if (
            saved.role === 'assistant'
            && payload.turnId
            && (!streamTurnRef.current || streamTurnRef.current === payload.turnId)
          ) {
            setStreaming(EMPTY_STREAM);
          }
          if (saved.deliverables?.length && saved.versions?.length) {
            setArtifactId('');
            setActivePanel('artifacts');
          }
          return;
        }
        if (event === 'done' || event === 'failed') {
          const payload = data as { turnId?: unknown; aborted?: boolean; refresh?: boolean } | null;
          const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
          if (streamTurnRef.current && turnId !== streamTurnRef.current) return;
          if (event === 'failed' || payload?.aborted || payload?.refresh) void loadHistory(sessionId);
          streamSeqRef.current = 0;
          streamTurnRef.current = '';
          setSending(false);
          setSendingSandbox(false);
          setStreaming(EMPTY_STREAM);
        }
      };

      const run = async () => {
        while (!ac.signal.aborted) {
          try {
            const res = await fetch(`/api/ext/${WEBCHAT}/stream/${encodeURIComponent(sessionId)}`, {
              headers: authHeaders(),
              signal: ac.signal,
            });
            if (res.status === 401) {
              window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
              ac.abort();
              break;
            }
            if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
            reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let eventName = 'message';
            let dataLines: string[] = [];
            const flush = () => {
              if (dataLines.length) {
                const raw = dataLines.join('\n');
                let parsed: unknown = raw;
                try {
                  parsed = JSON.parse(raw) as unknown;
                } catch {
                  /* 非 JSON 帧直接忽略 */
                }
                handleEvent(eventName, parsed);
              }
              eventName = 'message';
              dataLines = [];
            };
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let index: number;
              while ((index = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, index).replace(/\r$/, '');
                buffer = buffer.slice(index + 1);
                if (!line) flush();
                else if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              }
            }
            flush();
          } catch {
            if (ac.signal.aborted) break;
          } finally {
            if (isReady && !ac.signal.aborted && sseAbortRef.current === ac) resetReady();
            if (reader) {
              try {
                await reader.cancel();
              } catch {
                /* 已关闭 */
              }
              try {
                reader.releaseLock();
              } catch {
                /* 已释放 */
              }
              reader = undefined;
            }
          }
          if (ac.signal.aborted) break;
          reconnectAttempt += 1;
          await abortableDelay(
            Math.min(5000, 400 * 2 ** Math.min(reconnectAttempt - 1, 4)),
            ac.signal,
          );
        }
        if (sseAbortRef.current === ac) {
          sseAbortRef.current = null;
          sseSessionRef.current = '';
          sseReadyRef.current = null;
        }
        resolveReady(false);
      };

      void run();
      return waitForReadyOrAbort(ready, ac.signal, 2500);
    },
    [acknowledge, closeSse, loadSessions, loadHistory],
  );

  React.useEffect(() => {
    if (activeId && !authDisabled) void connectSse(activeId);
    else closeSse();
  }, [activeId, authDisabled, closeSse, connectSse]);

  React.useEffect(() => () => closeSse(), [closeSse]);

  React.useEffect(() => {
    void loadSessions();
    return () => { sessionLoadRef.current += 1; };
  }, [loadSessions]);

  React.useEffect(() => {
    if (!sending) return;
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 500);
    return () => window.clearInterval(timer);
  }, [sending, startedAt]);

  const scrollToBottom = React.useCallback((behavior: ScrollBehavior = 'smooth') => {
    pinnedToBottomRef.current = true;
    setShowScrollBottom(false);
    endRef.current?.scrollIntoView({ block: 'end', behavior });
  }, []);

  const handleMessageScroll = React.useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distanceFromBottom < 80;
    pinnedToBottomRef.current = pinned;
    setShowScrollBottom(!pinned && el.scrollHeight > el.clientHeight + 120);
  }, []);

  React.useEffect(() => {
    if (pinnedToBottomRef.current) {
      endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }
  }, [messages.length, sending, streaming.text]);

  // 输入框按内容自动增高（上限 140px）
  React.useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    // 空草稿不按窄屏折行的占位文案撑高，给消息详情留出空间。
    if (!draft) { el.style.height = '44px'; return; }
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(44, el.scrollHeight))}px`;
  }, [draft]);

  const protectPending = () => {
    if (!pendingRef.current) return false;
    showToast('上一条消息尚未确认，请先核对接收状态。', 'info');
    return true;
  };

  const hasDraft = !!draft || !!pendingFiles.length || !!quotedMessage || readingFiles;
  const composerBusyRef = React.useRef(false);
  React.useLayoutEffect(() => {
    composerBusyRef.current = hasDraft || recording || transcribing;
  }, [hasDraft, recording, transcribing]);
  const protectDraft = () => protectPending() || (hasDraft && !window.confirm('切换对话会丢弃当前草稿、附件和引用。仍要继续吗？'));

  const selectSession = (session: ChatSession) => {
    if (session.id === activeIdRef.current) return;
    if (protectDraft()) return;
    activate(session.id);
    setPendingFiles([]);
    setDraft('');
    setPreviewImage(null);
    void loadHistory(session.id);
    streamSeqRef.current = 0;
    streamTurnRef.current = '';
    setSending(false);
    setSendingSandbox(false);
    setAborting(false);
    setStreaming(EMPTY_STREAM);
    setQuotedMessage(null);
    pinnedToBottomRef.current = true;
    setShowScrollBottom(false);
    void connectSse(session.id);
  };

  const branch = async (message: ChatMessage) => {
    if (!activeId || branching || pendingRef.current || composerBusyRef.current) return;
    setBranching(true);
    try {
      const result = await api<{ ok: boolean; session: ChatSession }>('POST', `/api/ext/${WEBCHAT}/sessions/${encodeURIComponent(activeId)}/branch`, {
        cursor: message.cursor, atomId: message.atomId,
      });
      if (!result.ok) throw new Error();
      if (activeIdRef.current !== activeId) return;
      // 请求发出后用户仍能编辑。不能用发起时捕获的空草稿判断是否可以切换。
      if (pendingRef.current || composerBusyRef.current) {
        void loadSessions(undefined, 0, true);
        showToast('分支已创建，当前输入已保留。可从会话列表打开新分支。', 'info');
        return;
      }
      setSessionFilter('');
      filterRef.current = '';
      selectSession(result.session);
      void loadSessions(result.session.id);
      showToast('分支已创建。历史文本仅供查看，引用后可继续追问。', 'success');
    } catch {
      showToast('未能创建分支，请刷新历史后重试。', 'error');
    } finally {
      setBranching(false);
    }
  };

  const resetComposer = () => {
    activate('');
    setPendingFiles([]);
    setPreviewImage(null);
    setDraft('');
    streamSeqRef.current = 0;
    streamTurnRef.current = '';
    setSending(false);
    setSendingSandbox(false);
    setAborting(false);
    setStreaming(EMPTY_STREAM);
    setQuotedMessage(null);
    closeSse();
    textareaRef.current?.focus();
  };

  const newChat = () => {
    if (!protectDraft()) resetComposer();
  };

  const chooseNewChatMode = (mode: 'private' | 'group') => {
    choseNewChatModeRef.current = true;
    setNewChatMode(mode);
  };

  const abortActiveTurn = async () => {
    const sid = activeIdRef.current;
    const turnId = streamTurnRef.current;
    if (!sid || !turnId || aborting) return;
    setAborting(true);
    try {
      const result = await api<{ ok?: boolean; aborted?: boolean }>(
        'POST',
        `/api/ext/${WEBCHAT}/sessions/${encodeURIComponent(sid)}/abort`,
        { turnId },
      );
      if (activeIdRef.current !== sid) return;
      if (turnId ? streamTurnRef.current !== turnId : Boolean(streamTurnRef.current)) return;
      if (result.aborted !== true) {
        showToast('本轮已结束或已切换，无需停止', 'info');
        return;
      }
      streamSeqRef.current = 0;
      streamTurnRef.current = '';
      setSending(false);
      setSendingSandbox(false);
      setStreaming(EMPTY_STREAM);
      showToast('已请求停止本次生成', 'info');
    } catch (err) {
      if (activeIdRef.current === sid) showToast(errorCopy('停止生成失败', '请稍后重试', err), 'error');
    } finally {
      if (activeIdRef.current === sid) setAborting(false);
    }
  };

  const confirmDeleteSession = async () => {
    if (!pendingDelete) return;
    if (pendingDelete.id === activeIdRef.current && protectDraft()) return;
    setDeleting(true);
    try {
      const result = await api<{ ok: boolean; error?: string }>('DELETE', `/api/ext/${WEBCHAT}/sessions/${encodeURIComponent(pendingDelete.id)}`);
      if (!result.ok) throw new Error(result.error || '删除会话失败');
      if (pendingDelete.id === activeIdRef.current) resetComposer();
      setPendingDelete(null);
      await loadSessions();
      showToast('会话已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除会话失败', '请刷新页面后重试', err), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const downloadFile = async (file: ChatFile, message: ChatMessage) => {
    const name = fileNameOf(file);
    const path = file.file || file.url || '';
    if (!path) return;
    if (!file.file && file.url && /^https?:\/\//i.test(file.url)) {
      window.open(file.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const version = message.versions?.find(item => item.path === path);
    if (!version) return;
    const key = downloadKey(activeId, message.cursor, version);
    if (downloading.has(key)) return;
    setDownloading(current => new Set(current).add(key));
    try {
      await downloadDelivery(activeId, { cursor: message.cursor, path, sha256: version.sha256 }, name);
    } catch (err) {
      showToast(errorCopy('此版已清理或无法核实', '不会下载同名的其他版本', err), 'error');
    } finally {
      setDownloading(current => {
        const remaining = new Set(current);
        remaining.delete(key);
        return remaining;
      });
    }
  };

  const continueEditing = (version: DeliveryVersion, cursor: number) => {
    if (authDisabled || protectPending()) return;
    if (pendingFiles.some(file => 'delivery' in file && file.delivery.cursor === cursor && file.delivery.path === version.path)) return;
    if (pendingFiles.length >= 6 || pendingFiles.reduce((sum, item) => sum + item.size, version.bytes) > MAX_PENDING_TOTAL_BYTES) {
      showToast('请分批发送，每次最多 6 个文件、合计 24MB。', 'info');
      return;
    }
    const delivery = { cursor, path: version.path, sha256: version.sha256 };
    setPendingFiles(current => [...current, { name: version.path.split('/').pop()!, size: version.bytes, delivery }]);
    showToast('此版已加入草稿，请说明要改什么。发送时会重新核实原件。', 'info');
    textareaRef.current?.focus();
  };

  const copyMessage = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgIdx(idx);
      window.setTimeout(() => setCopiedMsgIdx((cur) => (cur === idx ? null : cur)), 1400);
    } catch {
      showToast('复制失败，请允许剪贴板权限后重试', 'error');
    }
  };

  const quoteMessage = (message: ChatMessage) => {
    if (protectPending()) return;
    setQuotedMessage(message);
    const selected = window.getSelection()?.toString().trim() ?? '';
    if (!draft && selected && message.text.includes(selected)) {
      setDraft(`> ${selected.replace(/\n+/g, '\n> ')}\n\n`);
    }
    textareaRef.current?.focus();
  };

  const regenerateFrom = (index: number) => {
    if (protectPending() || sending || waitingReceipt || draft || pendingFiles.length || quotedMessage) {
      showToast('请先处理当前消息或草稿。', 'info');
      return;
    }
    const message = messages[index];
    if (!message) return;
    let source = message;
    if (message.role === 'assistant') {
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const candidate = messages[cursor];
        if (candidate?.role === 'user') {
          source = candidate;
          break;
        }
      }
    }
    if (source.snapshot || !source.text.trim()) {
      showToast('这条消息没有可重生成的文本内容', 'info');
      return;
    }
    setQuotedMessage(source);
    void send(source.text, source);
  };

  const addPendingFiles = async (list: FileList | null): Promise<void> => {
    if (!list || list.length === 0 || readingFiles || pendingRef.current) return;
    setReadingFiles(true);
    const incoming: PendingUpload[] = [];
    let total = pendingFiles.reduce((sum, file) => sum + file.size, 0);
    for (const file of Array.from(list).slice(0, 6)) {
      const ext = `.${file.name.split('.').pop() ?? ''}`.toLowerCase();
      if (!DATA_FILE_EXTS.has(ext)) {
        showToast(`只支持 ${DATA_FILE_ACCEPT} 这些数据文件，请换一个再试`, 'error');
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        showToast(`${file.name} 超过 20MB 上限，请压缩后再上传`, 'error');
        continue;
      }
      if (total + file.size > MAX_PENDING_TOTAL_BYTES) {
        showToast('单次附件合计不能超过 24MB，请分批上传', 'error');
        break;
      }
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(new Error('读取文件失败'));
          reader.readAsDataURL(file);
        });
        if (!dataUrl.startsWith('data:')) throw new Error('读取文件失败');
        incoming.push({ name: file.name, dataUrl, size: file.size });
        total += file.size;
      } catch {
        showToast(`${file.name} 读取失败，请重新选择或刷新页面后重试`, 'error');
      }
    }
    if (activeIdRef.current === activeId && !pendingRef.current && incoming.length) setPendingFiles((current) => [...current, ...incoming].slice(0, 6));
    setReadingFiles(false);
  };

  const draftLooksSandbox = SANDBOX_HINTS.some((hint) => draft.toLowerCase().includes(hint));
  const activeChatType = activeId ? (activeId.startsWith('group:') ? 'group' : 'private') : newChatMode;
  const wakePrefixRequired = activeChatType === 'group' ? groupWakePrefixRequired : privateWakePrefixRequired;
  const composerPlaceholder = wakePrefixRequired
    ? `发送「${chatPrefix} 你好」来唤醒栞汐`
    : activeChatType === 'group'
      ? `已模拟 @栞汐，可直接发送或输入「${chatPrefix} 你好」`
      : '给栞汐发消息… 支持拖拽或粘贴数据文件';

  const send = async (overrideText?: string, quotedOverride?: ChatMessage | null) => {
    const retry = pendingRef.current;
    if (retry && (!uncertain || overrideText !== undefined)) return;
    if (overrideText !== undefined && (draft || pendingFiles.length || (quotedMessage && !quotedOverride))) {
      showToast('请先处理输入框中的草稿。', 'info');
      return;
    }
    const text = retry?.text ?? (overrideText ?? draft).trim();
    const chatType = activeChatType;
    const targetSessionId = activeId || `${chatType}:${Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')}`;
    if (sendInFlightRef.current.has(targetSessionId)) {
      showToast('正在等待上一条消息的回执，当前草稿尚未发送。', 'info');
      return;
    }
    if (
      authDisabled
      || (!text && pendingFiles.length === 0)
      || sending
      || recording
      || transcribing
      || readingFiles
    ) return;
    if (focus) returnToLive();
    const lowerText = text.toLowerCase();
    const likelySandbox = SANDBOX_HINTS.some((hint) => lowerText.includes(hint.toLowerCase()));
    const now = Date.now();
    const quoted = quotedOverride === undefined ? quotedMessage : quotedOverride;
    const attempt: SendAttempt = retry ?? {
      sessionId: targetSessionId,
      requestId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
      chatType, text, isAtBot: true,
      ...(quoted ? { quoted: {
        ...(!quoted.snapshot ? { messageId: quoted.atomId } : {}),
        text: quoted.text.slice(0, 4000), senderName: quoted.role === 'user' ? '我' : '栞汐',
      } } : {}),
      ...(pendingFiles.length ? { files: pendingFiles.map(file => 'delivery' in file
        ? { delivery: file.delivery } : { name: file.name, data: file.dataUrl }) } : {}),
    };
    if (attempt.sessionId !== targetSessionId) return;
    if (!retry && new Blob([JSON.stringify(attempt)]).size > MAX_SEND_BODY_BYTES) {
      if (overrideText !== undefined) setDraft(overrideText);
      showToast(`编码后的请求超过 32 MiB。${OVERSIZE_NOTICE}请分批上传附件或缩短正文后再发送。`, 'error');
      return;
    }
    pendingRef.current = attempt;
    setUnconfirmed(true);
    setUncertain(false);
    if (overrideText !== undefined) setDraft(overrideText);
    sendInFlightRef.current.add(targetSessionId);
    setInFlight(new Set(sendInFlightRef.current));
    setSending(true);
    setSendingSandbox(likelySandbox);
    setStartedAt(now);
    setElapsed(0);
    streamSeqRef.current = 0;
    streamTurnRef.current = '';
    setStreaming(EMPTY_STREAM);
    if (!activeId) {
      provisionalIdRef.current = targetSessionId;
      activate(targetSessionId);
    }
    const check = async () => {
      if (pendingRef.current === attempt) {
        const message = await reconcile(attempt, url => api<Receipt>('GET', url));
        if (message && activeIdRef.current === targetSessionId) {
          acknowledge(targetSessionId, message);
          setMessages(current => mergeSavedMessages(current, [message]));
        }
      }
      if (pendingRef.current === attempt) return false;
      void loadSessions(targetSessionId);
      showToast('消息已收到，未重复发送。执行结果请看会话回复。', 'info');
      return true;
    };
    let posted = false;
    try {
      if (retry && await check()) return;
      const connected = await connectSse(targetSessionId);
      if (activeIdRef.current !== targetSessionId || pendingRef.current !== attempt) return;
      if (!connected) throw new Error('实时连接未就绪，请刷新页面后重试');
      posted = true;
      const data = await api<Receipt>('POST', `/api/ext/${WEBCHAT}/send`, attempt);
      if (data.ok === false && !data.message && !data.received && pendingRef.current === attempt) {
        unlock();
        showToast(data.error || '未确认接收，草稿已保留。', 'error');
        return;
      }
      if (data.sessionId !== targetSessionId || !matchesReceipt(attempt, targetSessionId, data.message)) throw new Error('消息回执格式无效');
      acknowledge(targetSessionId, data.message);
      if (activeIdRef.current === targetSessionId) {
        const saved = [...(data.message ? [data.message] : []), ...(data.replies ?? [])];
        if (!saved.every(hasAnchor)) throw new Error('消息回执格式无效');
        if (saved.length) setMessages((current) => mergeSavedMessages(current, saved));
        if (streamSeqRef.current === 0 && !streamTurnRef.current) setStreaming(EMPTY_STREAM);
      }
      if (data.sessionId) void loadSessions(data.sessionId);
      if (!data.ok) showToast('消息已收到，但本轮未完成。请先查看运行详情，避免重复提交。', 'error');
      else if (data.duplicate) showToast('消息已收到，未重复执行。', 'info');
    } catch (err) {
      if (!posted && !retry) {
        if (pendingRef.current === attempt) unlock();
        showToast(errorCopy('尚未发出，草稿已保留', '请检查连接后重试', err), 'error');
        return;
      }
      if (posted) {
        try {
          if (await check()) return;
          // 代理可能有更小的上限。只有原会话明确查无此条，才能解除发送锁。
          if (err instanceof Error && 'status' in err && err.status === 413 && pendingRef.current === attempt) {
            unlock();
            showToast(`服务器拒绝了过大的请求。${OVERSIZE_NOTICE}请减少附件或缩短正文后重试。`, 'error');
            return;
          }
        } catch { /* 网络仍不可用，保留原编号与完整输入。 */ }
      }
      if (pendingRef.current === attempt) setUncertain(true);
    } finally {
      sendInFlightRef.current.delete(targetSessionId);
      setInFlight(new Set(sendInFlightRef.current));
      if (activeIdRef.current !== targetSessionId) return;
      const streamStillActive = streamSeqRef.current > 0 || Boolean(streamTurnRef.current);
      if (streamStillActive) {
        setSending(true);
      } else {
        setSending(false);
        setSendingSandbox(false);
        setStreaming(EMPTY_STREAM);
      }
    }
  };

  const activeSession = sessions.find((item) => item.id === activeId);
  const artifacts = React.useMemo<ArtifactItem[]>(() => {
    const items: ArtifactItem[] = [];
    [...messages].reverse().forEach((message) => {
      if (message.role !== 'assistant' || message.snapshot) return;
      const seen = new Set<string>();
      for (const [index, deliverable] of (message.deliverables ?? []).entries()) {
        const version = message.versions?.find(item => item.path === deliverable.path);
        if (!version || seen.has(deliverable.path)) continue;
        seen.add(deliverable.path);
        items.push({
          id: `${message.atomId}-deliverable-${index}`,
          title: deliverable.title || deliverable.path.split(/[\\/]/).pop() || '产物',
          path: deliverable.path,
          delivery: { cursor: message.cursor, path: version.path, sha256: version.sha256 },
          ...(deliverable.mime ? { mime: deliverable.mime } : {}),
          kind: deliverable.kind,
          atomId: message.atomId,
        });
      }
      for (const [index, file] of (message.files ?? []).entries()) {
        const path = file.file || file.url || '';
        const version = message.versions?.find(item => item.path === file.file);
        if (!path || seen.has(path) || (file.file && !version)) continue;
        seen.add(path);
        const title = fileNameOf(file);
        const ext = `.${title.split('.').pop() ?? ''}`.toLowerCase();
        items.push({
          id: `${message.atomId}-file-${index}`,
          title,
          path: file.file ? path : undefined,
          ...(version ? { delivery: { cursor: message.cursor, path, sha256: version.sha256 } } : {}),
          ...(file.url ? { url: file.url } : {}),
          kind: /\.(png|jpe?g|webp|gif)$/i.test(title) ? 'image' : ext === '.csv' ? 'table' : /\.(py|ts|tsx|js|jsx|html|css|json)$/i.test(title) ? 'code' : 'file',
          atomId: message.atomId,
        });
      }
    });
    return items;
  }, [messages]);

  React.useEffect(() => {
    if (artifacts.length > artifactCountRef.current && messages.some((message) => message.deliverables?.length)) {
      setActivePanel('artifacts');
    }
    artifactCountRef.current = artifacts.length;
  }, [artifacts.length, messages]);

  return (
    <div data-config-dirty={unconfirmed || hasDraft} className="flex h-[calc(100dvh-5rem)] min-h-[540px] flex-col gap-3.5 lg:h-[calc(100dvh-2rem)] lg:flex-row">
      <SessionList {...{ sessions, setSessions, sessionFilter, setSessionFilter, activeId, total,
        loading, loadSessions, showToast, newChat, selectSession, setPendingDelete }} />
      {/* 右侧沉浸式聊天画布 */}
      <section className="kenshio-surface flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] lg:h-full">
        <header className="flex items-center justify-between gap-3 border-b border-[var(--coss-border)] px-5 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="kenshio-brand-mark flex size-8 shrink-0 items-center justify-center rounded-xl text-[13px] font-bold text-white">
              汐
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-[var(--coss-text)]">
                {activeSession?.title || (activeId ? '当前对话' : '开启一段新对话')}
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[var(--coss-muted)]">
                <span className="size-1.5 rounded-full bg-[var(--coss-brand)]" />
                <span className="truncate">
                  {activeSession
                    ? `${activeSession.chatType === 'group' ? '群聊模拟空间' : '私聊空间'} · 支持隔离沙箱绘图与文件导出`
                    : '选择私聊或群聊模拟模式，发送消息自动保存会话'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
          {activeId && <HistorySearch key={activeId} id={activeId} locate={(hit) => void loadHistory(activeId, hit.cursor, hit)} />}
          {artifacts.length > 0 && (
            <button
              type="button"
              onClick={() => setActivePanel((value) => (value === 'artifacts' ? null : 'artifacts'))}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--coss-text)] shadow-2xs transition-colors hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-brand-fg)]"
            >
              <PanelRightOpen className="size-3.5" />
              产物 {artifacts.length}
            </button>
          )}
          {!activeId ? (
            <div className="inline-flex shrink-0 items-center rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-0.5 text-[12px]">
              <button
                type="button"
                onClick={() => chooseNewChatMode('private')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors',
                  newChatMode === 'private'
                    ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-2xs'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}
              >
                <User className="size-3" /> 私聊
              </button>
              <button
                type="button"
                onClick={() => chooseNewChatMode('group')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors',
                  newChatMode === 'group'
                    ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-2xs'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}
              >
                <Users className="size-3" /> 模拟群聊
              </button>
            </div>
          ) : (
            <span className="hidden shrink-0 items-center gap-1.5 rounded-full border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] px-2.5 py-1 text-[12px] font-medium text-[var(--coss-muted)] sm:inline-flex">
              <Bot className="size-3 text-[var(--coss-brand-fg)]" />
              网页工作台
            </span>
          )}
          </div>
        </header>

        {focus && <div className="flex justify-between bg-[var(--coss-brand-soft)] px-5 py-2 text-xs text-[var(--coss-brand-fg)]">
          <span>正在查看命中消息及之前的记录</span>
          <button type="button" onClick={returnToLive}>返回最新消息 ↓</button>
        </div>}
        {/* 消息流 */}
        <div
          ref={listRef}
          onScroll={handleMessageScroll}
          className="relative min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
        >
          <div className="mx-auto max-w-3xl space-y-5">
            {historyError && <p className="text-center text-xs text-rose-500">读取历史失败，请刷新会话后重试。</p>}
            {earlier && <button type="button" disabled={busy} className="mx-auto block rounded-lg bg-[var(--coss-surface-subtle)] px-3 py-2 text-xs text-[var(--coss-brand-fg)]"
              onClick={() => void loadHistory(activeId, earlier, undefined, Boolean(focus))}>{busy ? '加载中…' : '加载更早消息'}</button>}
            {messages.length === 0 && !sending && !historyError ? (
              <div className="mx-auto max-w-xl py-10 text-center">
                <div className="kenshio-brand-mark mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl text-xl font-bold text-white">
                  汐
                </div>
                <h2 className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                  你好，我是栞汐 · 随时开始对话
                </h2>
                <p className="mx-auto mt-1.5 max-w-md text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  这里与真实消息链路完全一致，支持长期记忆召回、工具调用与隔离沙箱执行。生成的图表、表格或文档会自动以卡片回传。
                </p>

                {authDisabled && (
                  <div className="mx-auto mt-4 max-w-md rounded-xl border border-amber-200/80 bg-amber-50/80 px-3.5 py-2.5 text-left text-[12px] leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                    当前处于无鉴权只读模式，为保护聊天历史与工作区文件，WebChat 会话读取与发送接口已自动锁定。开启管理员密码登录后即可正常对话。
                  </div>
                )}

                <div className="mt-6 grid gap-2.5 sm:grid-cols-2">
                  {STARTER_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      disabled={authDisabled || unconfirmed || !!draft || !!pendingFiles.length || !!quotedMessage}
                      onClick={() => {
                        if (wakePrefixRequired) {
                          setDraft(`${chatPrefix} ${item.prompt}`);
                          textareaRef.current?.focus();
                        } else {
                          void send(item.prompt);
                        }
                      }}
                      className="group cursor-pointer rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/75 p-3.5 text-left transition-colors hover:border-[var(--coss-brand-border)] hover:bg-[var(--coss-brand-soft)] disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-[var(--coss-text)]">{item.title}</span>
                        <span className="text-[12px] font-medium text-[var(--coss-brand-fg)]">
                          {item.tag}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--coss-muted)]">
                        {item.prompt}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((message, index) => (
                <div key={message.atomId} data-found={focus && focus.cursor === message.cursor ? true : undefined}
                  className={cn('kenshio-msg-in group flex gap-3', focus && focus.cursor === message.cursor && 'rounded-xl ring-2 ring-[var(--coss-brand)] ring-offset-4', message.role === 'user' ? 'justify-end' : 'justify-start')}>
                  {message.role === 'assistant' && (
                    <span className="kenshio-brand-mark mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-xl text-[12px] font-bold text-white">
                      汐
                    </span>
                  )}

                  <div className={cn('min-w-0 max-w-[85%] space-y-2', message.role === 'user' && 'items-end text-right')}>
                    {message.role === 'assistant' && message.reasoning && (
                      <ReasoningAccordion reasoning={message.reasoning} />
                    )}

                    <div
                      className={cn(
                        'inline-block max-w-full break-words rounded-[14px] px-4 py-2.5 text-left',
                        message.role === 'user'
                          ? 'rounded-br-[5px] bg-[var(--coss-chat-user-bg)] text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--coss-chat-user-fg)] shadow-[var(--coss-shadow-xs)]'
                          : 'rounded-bl-[5px] border border-[var(--coss-chat-ai-border)] bg-[var(--coss-chat-ai-bg)] text-[var(--coss-text)] shadow-[var(--coss-shadow-xs)]',
                      )}
                    >
                      {message.snapshot ? (
                        <div className="whitespace-pre-wrap text-[13px]"><span className="block text-[11px] opacity-70">分支快照 · 仅供查看或引用</span>{message.text || '（附件保留在原对话）'}</div>
                      ) : message.role === 'assistant' ? (
                        <MarkdownText
                          text={
                            message.text
                            || (message.files?.length || message.deliverables?.length
                              ? '已为你生成以下文件：'
                              : message.audios?.length
                                ? '已发送语音回复：'
                                : '')
                          }
                          onPrompt={(prompt) => void send(prompt)}
                          approvals={approvals}
                          decidingApprovalId={decidingApprovalId}
                          onDecideApproval={onDecideApproval}
                          onRefreshApprovals={onRefreshApprovals}
                          actionsDisabled={unconfirmed || sending || waitingReceipt || Boolean(streaming.text || streaming.reasoning || streaming.tools.length)}
                          onNavigate={(route) => {
                            const [nav, subTab] = route.includes('/') ? route.split('/') : [route, undefined];
                            if (nav) onNavigate?.(nav, subTab ?? '');
                          }}
                        />
                      ) : (
                        message.text
                      )}
                    </div>

                    <MessageAttachments {...{ activeId, message, setPreviewImage, downloadFile, downloading, continueEditing }}
                      openArtifact={id => { setArtifactId(id); setActivePanel('artifacts'); }} />
                    <RunDetails message={message} />

                    {/* 底部元信息 + 一键复制 */}
                    <div className={cn('flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-400', message.role === 'user' && 'justify-end')}>
                      {message.role === 'user' && message.requestId && !message.snapshot && <span title="仅表示服务器保存了消息，不代表任务成功">已收到</span>}
                      {message.role === 'assistant' && message.telemetry && (
                        <>
                          <span className="rounded-md bg-zinc-100 px-1.5 py-0.5 font-mono dark:bg-zinc-800/80">
                            {((message.telemetry.totalMs ?? 0) / 1000).toFixed(2)}s
                          </span>
                          {typeof message.telemetry.cacheHitRate === 'number' && (
                            <span className="rounded-md bg-[var(--coss-brand-soft)] px-1.5 py-0.5 text-[var(--coss-brand-fg)]">
                              缓存 {(message.telemetry.cacheHitRate * 100).toFixed(0)}%
                            </span>
                          )}
                          {message.telemetry.tools?.includes('sandbox_exec') && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-sky-50 px-1.5 py-0.5 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                              <Terminal className="size-2.5" /> 沙箱工具可用
                            </span>
                          )}
                        </>
                      )}
                      {message.text && (
                        <button
                          type="button"
                          onClick={() => void copyMessage(message.text, index)}
                          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 opacity-0 transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:bg-zinc-100 hover:text-zinc-700 group-hover:opacity-100 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                        >
                          {copiedMsgIdx === index ? <Check className="size-3 text-teal-500" /> : <Copy className="size-3" />}
                          <span>{copiedMsgIdx === index ? '已复制' : '复制'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => quoteMessage(message)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 opacity-0 transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:bg-zinc-100 hover:text-zinc-700 group-hover:opacity-100 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                        title="引用这条消息追问"
                      >
                        <Quote className="size-3" />
                        <span>引用</span>
                      </button>
                      {message.cursor && <button type="button" disabled={branching || recording || transcribing || unconfirmed || hasDraft}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:text-[var(--coss-brand-fg)] disabled:opacity-40"
                        title="复制截至这里的最近 50 条正文，每条最多 8000 字，不含附件和思考。请先处理草稿。" onClick={() => void branch(message)}>
                        <GitBranch className="size-3" />建分支
                      </button>}
                      {!message.snapshot && <button
                        type="button"
                        onClick={() => regenerateFrom(index)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 opacity-0 transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:bg-zinc-100 hover:text-zinc-700 group-hover:opacity-100 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                        title={`从此条重生成（${message.atomId.slice(0, 8)}）`}
                      >
                        <RefreshCw className="size-3" />
                        <span>重生成</span>
                      </button>}
                    </div>
                  </div>

                  {message.role === 'user' && (
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-zinc-50 dark:bg-zinc-100 dark:text-zinc-950">
                      <User className="size-3.5" />
                    </span>
                  )}
                </div>
              ))
            )}

            {/* 发送中状态（区分普通思考 vs 隔离沙箱步骤进度） */}
            {sending && !focus && (
              <div className="flex gap-3">
                <span className="kenshio-brand-mark mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-xl text-[12px] font-bold text-white">
                  汐
                </span>
                <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-teal-200/80 bg-teal-50/50 px-4 py-3 text-[13px] text-zinc-700 dark:border-teal-900/50 dark:bg-teal-950/25 dark:text-zinc-200">
                  {streaming.reasoning && <ReasoningAccordion reasoning={streaming.reasoning} />}
                  {streaming.text ? (
                    <MarkdownText text={streaming.text} actionsDisabled />
                  ) : (
                  <div className="flex items-center gap-2 font-medium">
                    <Loader2 className="size-3.5 animate-spin text-teal-600 dark:text-teal-400" />
                    <span>
                      {sendingSandbox
                        ? `正在等待回复或产物（${elapsed}s）…`
                        : `正在思考回复（${elapsed}s）…`}
                    </span>
                  </div>
                  )}
                  {streaming.tools.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[11.5px] text-teal-700/80 dark:text-teal-300/80 [overflow-wrap:anywhere]">
                      <span>工具请求进度（非执行结果）</span>
                      {streaming.tools.map((tool, toolIndex) => (
                        <span
                          key={`${tool}-${toolIndex}`}
                          className="rounded-md bg-teal-600/10 px-1.5 py-0.5 font-mono"
                        >
                          {tool}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>

        {/* 底部输入坞 */}
        <footer className="border-t border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/50 px-4 py-3 sm:px-6">
          <div className="mx-auto max-w-3xl">
            {waitingReceipt && !unconfirmed && <p role="status" className="mb-2 text-xs text-[var(--coss-muted)]">
              上一条消息已收到，正在等待回执。可以先写下一条，稍后再发送。
            </p>}
            {unconfirmed && <div role="status" className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--coss-muted)]">
              {uncertain ? '接收状态未确认，草稿已保留。重试会先核对原消息。' : '正在确认接收…'}
              {uncertain && <button type="button" className="underline" onClick={() => {
                if (window.confirm('原消息可能已经收到。放弃核对并继续编辑？再次发送将作为新消息处理。')) unlock();
              }}>继续编辑草稿</button>}
            </div>}
            {quotedMessage && (
              <div className="mb-2 flex items-start gap-2 rounded-xl border border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] px-3 py-2 text-[12px] text-[var(--coss-brand-fg)]">
                <Quote className="mt-0.5 size-3 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    引用{quotedMessage.role === 'user' ? '我的消息' : '栞汐的回复'}
                    {` · ${quotedMessage.atomId.slice(0, 8)}`}
                  </p>
                  <p className="mt-0.5 line-clamp-2 opacity-85">
                    {quotedMessage.text || '（媒体消息）'}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="取消引用"
                  disabled={unconfirmed}
                  onClick={() => setQuotedMessage(null)}
                  className="cursor-pointer rounded p-0.5 text-[var(--coss-brand-fg)] hover:bg-[var(--coss-surface)]/50"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}
            {showScrollBottom && (
              <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
                <button
                  type="button"
                  onClick={() => scrollToBottom('smooth')}
                  className="pointer-events-auto inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--coss-border-strong)] bg-[var(--coss-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--coss-text)] shadow-sm transition-[border-color,color,background-color] duration-150 hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-brand-fg)]"
                >
                  <ArrowDown className="size-3.5" />
                  回到底部
                </button>
              </div>
            )}
            <div
              onDragOver={(event) => {
                if (authDisabled || unconfirmed || sending) return;
                event.preventDefault();
                if (!dragActive) setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragActive(false);
                if (authDisabled || unconfirmed || sending) return;
                if (event.dataTransfer.files?.length) void addPendingFiles(event.dataTransfer.files);
              }}
              className={cn(
                  'flex items-end gap-2 rounded-[14px] border bg-[var(--coss-input-bg)] p-2 transition-[border-color,box-shadow,background-color] duration-150 focus-within:border-[var(--coss-brand)] focus-within:ring-2 focus-within:ring-[var(--coss-ring)] max-sm:flex-wrap max-sm:gap-y-0 max-sm:[&>button:last-child]:ml-auto',
                dragActive
                  ? 'border-[var(--coss-brand)] ring-2 ring-[var(--coss-ring)]'
                  : 'border-[var(--coss-border-strong)]',
              )}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={DATA_FILE_ACCEPT}
                className="hidden"
                onChange={(event) => {
                  void addPendingFiles(event.target.files);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                aria-label="上传数据文件到会话工作区"
                title="上传 csv / xlsx / pdf / txt / md / json 到会话工作区"
                disabled={authDisabled || unconfirmed || readingFiles || sending}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <Paperclip className="size-4" />
              </button>
              <button
                type="button"
                aria-label={recording ? '停止录音并转写' : '开始语音输入'}
                title={recording ? '停止录音并转写为文字' : '录音后将自动转写，不会直接发送'}
                disabled={unconfirmed || sending || transcribing || authDisabled}
                onClick={() => {
                  if (recording) stopRecording();
                  else void startRecording();
                }}
                className={cn(
                  'inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  recording
                    ? 'bg-rose-50 text-rose-600 hover:bg-rose-100 dark:bg-rose-950/40 dark:text-rose-300'
                    : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200',
                )}
              >
                {transcribing ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : recording ? (
                  <Square className="size-3.5 fill-current" />
                ) : (
                  <Mic className="size-4" />
                )}
              </button>
              {recording && (
                <button
                  type="button"
                  aria-label="取消录音"
                  title="取消录音并丢弃本次音频"
                  onClick={cancelRecording}
                  className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-rose-600 dark:hover:bg-zinc-800 dark:hover:text-rose-300"
                >
                  <X className="size-4" />
                </button>
              )}
              <div className="min-w-0 flex-1 max-sm:order-first max-sm:basis-full">
                {transcribing && (
                  <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[12px] text-teal-700 dark:text-teal-300">
                    <Loader2 className="size-3 animate-spin" />
                    正在把录音转成文字，请稍候…
                  </div>
                )}
                {pendingFiles.length > 0 && (
                  <div className="mb-1.5 flex flex-wrap gap-1.5 px-1">
                    {pendingFiles.map((file, index) => (
                      <span
                        key={`${file.name}-${index}`}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-zinc-100 px-2 py-1 text-[12px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                      >
                        <FileText className="size-3 shrink-0 text-zinc-400" />
                        <span className="truncate">{file.name}{'delivery' in file && ` · 版本 ${file.delivery.sha256.slice(0, 8)}`}</span>
                        <span className="shrink-0 font-mono text-[11.5px] text-zinc-400">
                          {(file.size / 1024).toFixed(0)}KB
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${file.name}`}
                          disabled={unconfirmed}
                          onClick={() => setPendingFiles((current) => current.filter((_, i) => i !== index))}
                          className="cursor-pointer text-zinc-400 hover:text-rose-600"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <textarea
                  ref={textareaRef}
                  value={draft}
                  disabled={authDisabled || unconfirmed}
                  onChange={(event) => setDraft(event.target.value)}
                  onPaste={(event) => {
                    if (authDisabled || sending) return;
                    const files = event.clipboardData?.files;
                    if (files && files.length > 0) {
                      event.preventDefault();
                      void addPendingFiles(files);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                  rows={1}
                  aria-label="给栞汐发消息"
                  placeholder={composerPlaceholder}
                  className="max-h-[140px] min-h-[38px] w-full resize-none bg-transparent px-2.5 py-2 text-[13px] leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 disabled:opacity-50 dark:text-zinc-100"
                />
              </div>
              {sending && activeId ? (
                <button
                  type="button"
                  onClick={() => void abortActiveTurn()}
                  disabled={aborting || !streamTurnRef.current}
                  className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[10px] border border-rose-300 bg-rose-50 px-3.5 text-[13px] font-medium text-rose-700 transition-colors hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
                >
                  {aborting ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3.5 fill-current" />}
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void send()}
                  disabled={authDisabled || waitingReceipt || (unconfirmed && !uncertain) || (!draft.trim() && pendingFiles.length === 0) || readingFiles || sending || recording || transcribing}
                  className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[10px] bg-[var(--coss-brand)] px-4 text-[13px] font-medium text-[var(--coss-brand-btn-fg)] transition-[background-color,transform] duration-150 hover:bg-[var(--coss-brand-hover)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {sending || waitingReceipt ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                  <span>{waitingReceipt ? '等待回执' : uncertain ? '核对并重试' : '发送'}</span>
                </button>
              )}
            </div>
            <div className="mt-1.5 flex items-center justify-between px-1 text-[12px] text-zinc-400">
              <span className="inline-flex items-center gap-1">
                {recording ? (
                  <>
                    <span className="size-1.5 animate-pulse rounded-full bg-rose-500" />
                    <span className="text-rose-600 dark:text-rose-300">正在录音，点击停止后转写，不会自动发送</span>
                  </>
                ) : transcribing ? (
                  <>
                    <Loader2 className="size-3 animate-spin text-teal-500" />
                    <span className="text-teal-700 dark:text-teal-300">语音转写中，完成后会填入输入框</span>
                  </>
                ) : draftLooksSandbox ? (
                  <>
                    <Sparkles className="size-3 text-teal-500" />
                    <span className="text-teal-700 dark:text-teal-300">绘图或脚本可能需要等待，实际产物以回复为准</span>
                  </>
                ) : (
                  <span className="hidden sm:inline">支持自然语言对话、绘图、表格分析与记忆召回</span>
                )}
              </span>
              <span className="hidden sm:inline">Enter 发送 · Shift+Enter 换行</span>
            </div>
          </div>
        </footer>
      </section>

      <ArtifactDrawer
        open={activePanel === 'artifacts'}
        onClose={() => setActivePanel(null)}
        artifacts={artifacts}
        selectedId={artifactId}
        onSelect={setArtifactId}
        sessionId={activeId}
        width={drawerWidth}
        onWidthChange={setDrawerWidth}
        showToast={showToast}
      />

      {/* 图片大图灯箱预览 */}
      {previewImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => setPreviewImage(null)}
        >
          <button
            type="button"
            aria-label="关闭预览"
            className="absolute right-5 top-5 rounded-full bg-white/15 p-2 text-white hover:bg-white/25"
            onClick={() => setPreviewImage(null)}
          >
            <X className="size-5" />
          </button>
          <img
            src={previewImage}
            alt="大图预览"
            className="max-h-[88vh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {/* 删除会话二次确认弹窗 */}
      <Modal
        open={Boolean(pendingDelete)}
        onClose={() => !deleting && setPendingDelete(null)}
        preventClose={deleting}
        size="sm"
        title="删除这段对话？"
        description={`将删除「${pendingDelete?.title || pendingDelete?.id || ''}」的网页聊天记录，删除后无法恢复。`}
        footer={
          <>
            <button
              type="button"
              disabled={deleting}
              className="rounded-xl border border-zinc-200 px-3.5 py-1.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900"
              onClick={() => setPendingDelete(null)}
            >
              取消
            </button>
            <button
              type="button"
              disabled={deleting}
              className="rounded-xl bg-rose-600 px-3.5 py-1.5 text-[13px] font-medium text-white hover:bg-rose-500 disabled:opacity-50"
              onClick={() => void confirmDeleteSession()}
            >
              {deleting ? '删除中…' : '确认删除'}
            </button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
          仅移除网页端历史消息，不影响已沉淀到记忆星图中的长期记忆。
        </p>
      </Modal>
    </div>
  );
}
