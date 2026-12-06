import * as React from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  MessageSquarePlus,
  Mic,
  PanelRightOpen,
  Paperclip,
  Pencil,
  Quote,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { Modal } from '../components/ui/coss';
import { ArtifactDrawer, type ArtifactItem } from '../components/ArtifactDrawer';
import { MarkdownText } from '../components/Markdown';
import { api, authHeaders, cn, formatTimeShort, errorCopy } from '../lib/utils';
import type { ApprovalDecisionResult, PendingApproval } from '../types';

interface ChatFile {
  name?: string;
  file?: string;
  url?: string;
}

interface Deliverable {
  path: string;
  title?: string;
  mime?: string;
  kind: 'markdown' | 'code' | 'image' | 'table' | 'file';
}

interface PendingUpload {
  name: string;
  dataUrl: string;
  size: number;
}

const DATA_FILE_ACCEPT = '.csv,.xlsx,.pdf,.txt,.md,.json';
const DATA_FILE_EXTS = new Set(['.csv', '.xlsx', '.pdf', '.txt', '.md', '.json']);
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PENDING_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_TRANSCRIBE_BYTES = 5 * 1024 * 1024;

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  atomId?: string;
  images?: string[];
  audios?: string[];
  files?: ChatFile[];
  deliverables?: Deliverable[];
  reasoning?: string;
  telemetry?: {
    route?: string;
    totalMs?: number;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    cacheHitRate?: number;
    tools?: string[];
  };
  ts: string;
}

interface ChatSession {
  id: string;
  chatType: 'private' | 'group';
  title: string;
  updatedAt: string;
  messages?: ChatMessage[];
}

interface ChatDefaults {
  defaultMode?: string;
  mockGroupId?: string;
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

function fileNameOf(file: ChatFile): string {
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

function mergeSavedMessages(current: ChatMessage[], saved: ChatMessage[]): ChatMessage[] {
  const known = new Set(current.map((item) => item.atomId));
  const added = saved.filter((item) => item.atomId && !known.has(item.atomId));
  return added.length ? [...current, ...added].sort((a, b) => a.ts.localeCompare(b.ts)) : current;
}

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
  const [chatDefaults, setChatDefaults] = React.useState<ChatDefaults>({});
  const [newChatMode, setNewChatMode] = React.useState<'private' | 'group'>('private');
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [draft, setDraft] = React.useState('');
  const [pendingFiles, setPendingFiles] = React.useState<PendingUpload[]>([]);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [sending, setSending] = React.useState(false);
  const [aborting, setAborting] = React.useState(false);
  const [sendingSandbox, setSendingSandbox] = React.useState(false);
  const [startedAt, setStartedAt] = React.useState(0);
  const [elapsed, setElapsed] = React.useState(0);
  const [downloading, setDownloading] = React.useState('');
  const [copiedMsgIdx, setCopiedMsgIdx] = React.useState<number | null>(null);
  const [previewImage, setPreviewImage] = React.useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<ChatSession | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [renamingId, setRenamingId] = React.useState('');
  const [renameDraft, setRenameDraft] = React.useState('');
  const [renaming, setRenaming] = React.useState(false);
  const [streaming, setStreaming] = React.useState<StreamingState>(EMPTY_STREAM);
  const [activePanel, setActivePanel] = React.useState<WebChatPanel>(null);
  const [drawerWidth, setDrawerWidth] = React.useState(420);
  const [recording, setRecording] = React.useState(false);
  const [transcribing, setTranscribing] = React.useState(false);
  const [quotedMessage, setQuotedMessage] = React.useState<ChatMessage | null>(null);
  const [showScrollBottom, setShowScrollBottom] = React.useState(false);
  const [dragActive, setDragActive] = React.useState(false);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const endRef = React.useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = React.useRef(true);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const activeIdRef = React.useRef('');
  const autoSelectSessionRef = React.useRef(true);
  const choseNewChatModeRef = React.useRef(false);
  const sessionLoadRef = React.useRef(0);
  const sseAbortRef = React.useRef<AbortController | null>(null);
  const sseSessionRef = React.useRef('');
  const sseReadyRef = React.useRef<Promise<boolean> | null>(null);
  const artifactCountRef = React.useRef(0);
  const sendInFlightRef = React.useRef(new Set<string>());
  const streamSeqRef = React.useRef(0);
  const streamTurnRef = React.useRef('');
  const mediaRecorderRef = React.useRef<MediaRecorder | null>(null);
  const recordingStreamRef = React.useRef<MediaStream | null>(null);
  const recordingChunksRef = React.useRef<Blob[]>([]);
  const recordingCancelledRef = React.useRef(false);
  const recordingStartRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  const activate = React.useCallback((sessionId: string) => {
    autoSelectSessionRef.current = false;
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
  }, []);

  const loadSessions = React.useCallback(async (selectId?: string) => {
    const request = ++sessionLoadRef.current;
    if (authDisabled) {
      setSessions([]);
      activate('');
      autoSelectSessionRef.current = true;
      setMessages([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const data = await api<{ sessions: ChatSession[]; defaults?: ChatDefaults }>(
        'GET',
        `/api/ext/${WEBCHAT}/sessions?limit=100`,
      );
      if (request !== sessionLoadRef.current) return;
      const next = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(next);
      if (data.defaults) {
        setChatDefaults(data.defaults);
        if (!choseNewChatModeRef.current && (data.defaults.defaultMode === 'group' || data.defaults.defaultMode === 'private')) {
          setNewChatMode(data.defaults.defaultMode);
        }
      }
      if (selectId && activeIdRef.current !== selectId) return;
      const currentId = activeIdRef.current;
      const target = currentId || (autoSelectSessionRef.current ? next[0]?.id : undefined);
      if (target) {
        const found = next.find((item) => item.id === target);
        activate(target);
        setMessages((current) => target === currentId && current.length
          ? mergeSavedMessages(current, found?.messages ?? [])
          : found?.messages ?? []);
      } else {
        setMessages([]);
      }
    } catch (err) {
      if (request === sessionLoadRef.current) {
        showToast(errorCopy('读取 WebChat 会话失败', '请刷新页面后重试', err), 'error');
      }
    } finally {
      if (request === sessionLoadRef.current) setLoading(false);
    }
  }, [activate, authDisabled, showToast]);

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
            if (sendInFlightRef.current.has(sessionId)) return;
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
              tools: [...current.tools, event === 'tool_end' ? `${tool} ✓` : tool],
            }));
          }
          return;
        }
        if (event === 'deliverable') {
          setActivePanel('artifacts');
          return;
        }
        if (event === 'message_saved') {
          const payload = data as { sessionId?: string; turnId?: string; message?: ChatMessage } | null;
          const saved = payload?.message;
          if (payload?.sessionId !== sessionId || !saved?.atomId) return;
          setMessages((current) => mergeSavedMessages(current, [saved]));
          if (
            saved.role === 'assistant'
            && payload.turnId
            && (!streamTurnRef.current || streamTurnRef.current === payload.turnId)
          ) {
            setStreaming(EMPTY_STREAM);
          }
          if (saved.deliverables?.length) setActivePanel('artifacts');
          return;
        }
        if (event === 'done' || event === 'failed') {
          const payload = data as { turnId?: unknown } | null;
          const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
          if (streamTurnRef.current && turnId !== streamTurnRef.current) return;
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
    [closeSse, loadSessions],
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
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(44, el.scrollHeight))}px`;
  }, [draft]);

  const selectSession = (session: ChatSession) => {
    if (session.id === activeIdRef.current) return;
    activate(session.id);
    setMessages(session.messages ?? []);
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

  const newChat = () => {
    activate('');
    setMessages([]);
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
    setDeleting(true);
    try {
      await api('DELETE', `/api/ext/${WEBCHAT}/sessions/${encodeURIComponent(pendingDelete.id)}`);
      if (pendingDelete.id === activeIdRef.current) newChat();
      setPendingDelete(null);
      await loadSessions();
      showToast('会话已删除', 'success');
    } catch (err) {
      showToast(errorCopy('删除会话失败', '请刷新页面后重试', err), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const downloadFile = async (file: ChatFile) => {
    const name = fileNameOf(file);
    const path = file.file || file.url || '';
    if (!path) return;
    if (!file.file && file.url && /^https?:\/\//i.test(file.url)) {
      window.open(file.url, '_blank', 'noopener,noreferrer');
      return;
    }
    setDownloading(name);
    try {
      const query = new URLSearchParams({ sessionId: activeId, path, name });
      const res = await fetch(`/api/ext/${WEBCHAT}/file?${query.toString()}`, { headers: authHeaders() });
      if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      showToast(errorCopy('文件下载失败', '请刷新页面后重试', err), 'error');
    } finally {
      setDownloading('');
    }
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
    setQuotedMessage(message);
    const selected = window.getSelection()?.toString().trim() ?? '';
    if (selected && message.text.includes(selected)) {
      setDraft(`> ${selected.replace(/\n+/g, '\n> ')}\n\n`);
    }
    textareaRef.current?.focus();
  };

  const regenerateFrom = (index: number) => {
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
    if (!source.text.trim()) {
      showToast('这条消息没有可重生成的文本内容', 'info');
      return;
    }
    setQuotedMessage(source);
    void send(source.text, source);
  };

  const addPendingFiles = async (list: FileList | null): Promise<void> => {
    if (!list || list.length === 0) return;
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
    if (incoming.length) setPendingFiles((current) => [...current, ...incoming].slice(0, 6));
  };

  const releaseRecordingStream = () => {
    const stream = recordingStreamRef.current;
    recordingStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
  };

  const transcribeRecording = async (blob: Blob): Promise<void> => {
    if (!blob.size) {
      showToast('没有录到声音，请靠近麦克风重试或直接输入文字', 'error');
      return;
    }
    if (blob.size > MAX_TRANSCRIBE_BYTES) {
      showToast('录音不能超过 5MB，请缩短录音后重试', 'error');
      return;
    }
    setTranscribing(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('读取录音失败'));
        reader.readAsDataURL(blob);
      });
      const mime = blob.type.split(';', 1)[0]?.toLowerCase() ?? '';
      const extension = mime === 'audio/mp4' || mime === 'audio/x-m4a' || mime === 'audio/m4a'
        ? 'm4a'
        : mime === 'audio/ogg'
          ? 'ogg'
          : mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave'
            ? 'wav'
            : mime === 'audio/mpeg' || mime === 'audio/mp3'
              ? 'mp3'
              : 'webm';
      const result = await api<{ ok?: boolean; text?: string; error?: string }>(
        'POST',
        `/api/ext/${WEBCHAT}/transcribe`,
        { audio: dataUrl, filename: `recording.${extension}` },
      );
      if (result.ok === false) {
        showToast(String(result.error || '语音转写失败，请检查语音模型配置后重试'), 'error');
        return;
      }
      const text = String(result.text ?? '').trim();
      if (!text) {
        showToast('没有识别到语音内容，请靠近麦克风重试或直接输入文字', 'error');
        return;
      }
      setDraft((current) => (current.trim() ? `${current.trimEnd()}\n${text}` : text));
      textareaRef.current?.focus();
      showToast('语音已转写，请确认后发送', 'success');
    } catch (err) {
      showToast(errorCopy('语音转写失败', '请检查语音模型配置后重试', err), 'error');
    } finally {
      setTranscribing(false);
    }
  };

  const beginRecording = async (): Promise<void> => {
    if (recording || transcribing || sending) return;
    if (authDisabled) {
      showToast('无鉴权模式已禁止录音，请登录后再试', 'error');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('当前浏览器不支持录音，请切换到最新版 Chrome 或 Edge，或直接输入文字', 'error');
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name ?? '')
        : '';
      showToast(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试'
          : '无法启动麦克风，请检查系统录音权限后重试',
        'error',
      );
      return;
    }
    if (!mountedRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    const preferredMime = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ].find((mime) => MediaRecorder.isTypeSupported(mime));
    let recorder: MediaRecorder;
    try {
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      showToast('无法启动录音，请检查麦克风设备后重试', 'error');
      return;
    }

    recordingStreamRef.current = stream;
    recordingChunksRef.current = [];
    recordingCancelledRef.current = false;
    mediaRecorderRef.current = recorder;
    setRecording(true);

    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size > 0) recordingChunksRef.current.push(event.data);
    });
    recorder.addEventListener('error', () => {
      recordingCancelledRef.current = true;
      setRecording(false);
      releaseRecordingStream();
      showToast('录音过程中出现问题，请检查麦克风权限后重试', 'error');
    });
    recorder.addEventListener('stop', () => {
      setRecording(false);
      releaseRecordingStream();
      const chunks = recordingChunksRef.current;
      recordingChunksRef.current = [];
      mediaRecorderRef.current = null;
      if (recordingCancelledRef.current) {
        recordingCancelledRef.current = false;
        return;
      }
      if (!chunks.length) {
        showToast('没有录到声音，请靠近麦克风重试或直接输入文字', 'error');
        return;
      }
      const type = recorder.mimeType || preferredMime || 'audio/webm';
      void transcribeRecording(new Blob(chunks, { type }));
    });
    try {
      recorder.start(250);
    } catch {
      mediaRecorderRef.current = null;
      recordingChunksRef.current = [];
      setRecording(false);
      releaseRecordingStream();
      showToast('无法启动录音，请检查麦克风设备后重试', 'error');
    }
  };

  const startRecording = async (): Promise<void> => {
    if (recordingStartRef.current) return;
    recordingStartRef.current = true;
    try {
      await beginRecording();
    } finally {
      recordingStartRef.current = false;
    }
  };

  const stopRecording = (): void => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    recorder.stop();
  };

  const cancelRecording = (): void => {
    const recorder = mediaRecorderRef.current;
    recordingCancelledRef.current = true;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    } else {
      releaseRecordingStream();
      setRecording(false);
      recordingChunksRef.current = [];
    }
    showToast('已取消本次录音', 'info');
  };

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recordingCancelledRef.current = true;
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Recorder may already be shutting down.
        }
      }
      const stream = recordingStreamRef.current;
      recordingStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      recordingChunksRef.current = [];
    };
  }, []);

  const activeChatType = activeId ? (activeId.startsWith('group:') ? 'group' : 'private') : newChatMode;
  const wakePrefixRequired = activeChatType === 'group' ? groupWakePrefixRequired : privateWakePrefixRequired;
  const composerPlaceholder = wakePrefixRequired
    ? `发送「${chatPrefix} 你好」来唤醒栞汐`
    : activeChatType === 'group'
      ? `已模拟 @栞汐，可直接发送或输入「${chatPrefix} 你好」`
      : '给栞汐发消息… 支持拖拽或粘贴数据文件';

  const send = async (overrideText?: string, quotedOverride?: ChatMessage | null) => {
    const text = (overrideText ?? draft).trim();
    const chatType = activeChatType;
    const targetSessionId =
      activeId ||
      (chatType === 'group'
        ? `group:${chatDefaults.mockGroupId || 'webchat-test-group'}`
        : `private:${chatDefaults.senderId || 'web-guest'}`);
    if (
      authDisabled
      || (!text && pendingFiles.length === 0)
      || sending
      || recording
      || transcribing
      || sendInFlightRef.current.has(targetSessionId)
    ) return;
    const lowerText = text.toLowerCase();
    const likelySandbox = SANDBOX_HINTS.some((hint) => lowerText.includes(hint.toLowerCase()));
    const now = Date.now();
    const quoted = quotedOverride === undefined ? quotedMessage : quotedOverride;
    sendInFlightRef.current.add(targetSessionId);
    setSending(true);
    setSendingSandbox(likelySandbox);
    setStartedAt(now);
    setElapsed(0);
    streamSeqRef.current = 0;
    streamTurnRef.current = '';
    setStreaming(EMPTY_STREAM);
    const filesToSend = pendingFiles;
    if (!activeId) activate(targetSessionId);
    try {
      const connected = await connectSse(targetSessionId);
      if (activeIdRef.current !== targetSessionId) return;
      if (!connected) throw new Error('实时连接未就绪，请刷新页面后重试');
      setDraft((current) => current === draft ? '' : current);
      setPendingFiles((current) => current.filter((file) => !filesToSend.includes(file)));
      setQuotedMessage((current) => current === quotedMessage ? null : current);
      const data = await api<{
        ok: boolean;
        sessionId?: string;
        message?: ChatMessage;
        replies?: ChatMessage[];
        error?: string;
      }>(
        'POST',
        `/api/ext/${WEBCHAT}/send`,
        {
          sessionId: targetSessionId,
          chatType,
          text,
          isAtBot: true,
          ...(quoted
            ? {
                quoted: {
                  ...(quoted.atomId ? { messageId: quoted.atomId } : {}),
                  text: quoted.text.slice(0, 4000),
                  senderName: quoted.role === 'user' ? '我' : '栞汐',
                },
              }
            : {}),
          ...(filesToSend.length
            ? { files: filesToSend.map((file) => ({ name: file.name, data: file.dataUrl })) }
            : {}),
        },
      );
      if (activeIdRef.current === targetSessionId) {
        const saved = [...(data.message ? [data.message] : []), ...(data.replies ?? [])];
        if (saved.length) setMessages((current) => mergeSavedMessages(current, saved));
        if (streamSeqRef.current === 0 && !streamTurnRef.current) setStreaming(EMPTY_STREAM);
      }
      if (data.sessionId) await loadSessions(data.sessionId);
      if (!data.ok) throw new Error(data.error || '发送失败');
    } catch (err) {
      showToast(errorCopy('发送失败', '请刷新页面后重试', err), 'error');
    } finally {
      sendInFlightRef.current.delete(targetSessionId);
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
    const seen = new Set<string>();
    messages.forEach((message, messageIndex) => {
      for (const [index, deliverable] of (message.deliverables ?? []).entries()) {
        if (!deliverable.path || seen.has(deliverable.path)) continue;
        seen.add(deliverable.path);
        items.push({
          id: `${message.atomId ?? messageIndex}-deliverable-${index}`,
          title: deliverable.title || deliverable.path.split(/[\\/]/).pop() || '产物',
          path: deliverable.path,
          ...(deliverable.mime ? { mime: deliverable.mime } : {}),
          kind: deliverable.kind,
          ...(message.atomId ? { atomId: message.atomId } : {}),
        });
      }
      for (const [index, file] of (message.files ?? []).entries()) {
        const path = file.file || file.url || '';
        if (!path || seen.has(path)) continue;
        seen.add(path);
        const title = fileNameOf(file);
        const ext = `.${title.split('.').pop() ?? ''}`.toLowerCase();
        items.push({
          id: `${message.atomId ?? messageIndex}-file-${index}`,
          title,
          path: file.file ? path : undefined,
          ...(file.url ? { url: file.url } : {}),
          kind: /\.(png|jpe?g|webp|gif)$/i.test(title) ? 'image' : ext === '.csv' ? 'table' : /\.(py|ts|tsx|js|jsx|html|css|json)$/i.test(title) ? 'code' : 'file',
          ...(message.atomId ? { atomId: message.atomId } : {}),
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

  const filteredSessions = React.useMemo(() => {
    const q = sessionFilter.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => `${s.title} ${s.id}`.toLowerCase().includes(q));
  }, [sessions, sessionFilter]);
  const draftLooksSandbox = SANDBOX_HINTS.some((hint) => draft.toLowerCase().includes(hint.toLowerCase()));

  return (
    <div className="flex h-[calc(100dvh-5rem)] min-h-[540px] flex-col gap-3.5 lg:h-[calc(100dvh-2rem)] lg:flex-row">
      {/* 左侧会话列表 */}
      <aside className="kenshio-surface flex min-h-0 max-h-[220px] w-full shrink-0 flex-col rounded-[14px] p-3 lg:h-full lg:max-h-none lg:w-[276px]">
        <div className="flex items-center justify-between gap-2 pb-2.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[var(--coss-text)]">对话列表</span>
            <span className="rounded-full bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--coss-muted)]">
              {sessions.length}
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
            placeholder="搜索历史对话…"
            className="h-8 w-full rounded-[10px] border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] pl-8 pr-3 text-[13px] text-[var(--coss-text)] outline-none transition-[border-color,background-color,box-shadow] duration-150 placeholder:text-[var(--coss-muted)]/70 focus:border-[var(--coss-brand)] focus:bg-[var(--coss-input-bg)] focus:ring-2 focus:ring-[var(--coss-ring)]"
          />
        </div>

        <div ref={listRef} className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
          {loading && sessions.length === 0 ? (
            <div className="space-y-2 py-2">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-12 animate-pulse rounded-[10px] bg-black/[0.04] dark:bg-white/[0.05]" />
              ))}
            </div>
          ) : filteredSessions.length === 0 ? (
            <div className="rounded-[12px] border border-dashed border-black/[0.1] p-5 text-center text-[12px] leading-relaxed text-zinc-500 dark:border-white/[0.1]">
              {sessions.length === 0
                ? '还没有对话记录，在右侧打声招呼即可开始，支持沙箱绘图与文件生成。'
                : '没有匹配的对话记录。'}
            </div>
          ) : (
            filteredSessions.map((session) => {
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
        </div>
      </aside>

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

        {/* 消息流 */}
        <div
          ref={listRef}
          onScroll={handleMessageScroll}
          className="relative min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6"
        >
          <div className="mx-auto max-w-3xl space-y-5">
            {messages.length === 0 && !sending ? (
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
                      disabled={authDisabled}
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
                <div key={`${message.ts}-${index}`} className={cn('kenshio-msg-in group flex gap-3', message.role === 'user' ? 'justify-end' : 'justify-start')}>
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
                      {message.role === 'assistant' ? (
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
                          actionsDisabled={sending || Boolean(streaming.text || streaming.reasoning || streaming.tools.length)}
                          onNavigate={(route) => {
                            const [nav, subTab] = route.includes('/') ? route.split('/') : [route, undefined];
                            if (nav) onNavigate?.(nav, subTab ?? '');
                          }}
                        />
                      ) : (
                        message.text
                      )}
                    </div>

                    {/* 语音消息（TTS 出站语音或用户语音附件） */}
                    {message.audios && message.audios.length > 0 && (
                      <div className={cn('flex flex-wrap gap-2', message.role === 'user' && 'justify-end')}>
                        {message.audios.map((src, audioIndex) => (
                          <audio
                            key={`${src.slice(0, 36)}-${audioIndex}`}
                            controls
                            preload="metadata"
                            src={src}
                            className="h-9 max-w-[300px] rounded-lg"
                          />
                        ))}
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
                          const downloadable = Boolean(file.file || file.url);
                          return (
                            <button
                              key={`${name}-${fileIndex}`}
                              type="button"
                              onClick={() => { if (downloadable) void downloadFile(file); }}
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
                                      ? downloading === name ? '正在准备下载…' : '点击下载产物'
                                      : '已存入当前会话工作区'}
                                  </span>
                                </span>
                              </span>
                              {downloadable && downloading === name ? (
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
                              onClick={() => setActivePanel('artifacts')}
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
                                  交稿产物 · {deliverable.kind}
                                </span>
                              </span>
                              <PanelRightOpen className="size-4 shrink-0 text-teal-600 dark:text-teal-300" />
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* 底部元信息 + 一键复制 */}
                    <div className={cn('flex flex-wrap items-center gap-1.5 text-[12px] text-zinc-400', message.role === 'user' && 'justify-end')}>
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
                              <Terminal className="size-2.5" /> 隔离沙箱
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
                      <button
                        type="button"
                        onClick={() => regenerateFrom(index)}
                        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 opacity-0 transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:bg-zinc-100 hover:text-zinc-700 group-hover:opacity-100 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                        title={`从此条重生成${message.atomId ? `（${message.atomId.slice(0, 8)}）` : ''}`}
                      >
                        <RefreshCw className="size-3" />
                        <span>重生成</span>
                      </button>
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
            {sending && (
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
                        ? `沙箱任务执行中（${elapsed}s）：正在隔离环境运行并等待回传产物…`
                        : `正在思考回复（${elapsed}s）…`}
                    </span>
                  </div>
                  )}
                  {streaming.tools.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[11.5px] text-teal-700/80 dark:text-teal-300/80">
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
                  {sendingSandbox && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-teal-700/80 dark:text-teal-300/80">
                      <span className="inline-flex items-center gap-1">
                        <span className="size-1.5 rounded-full bg-teal-500" /> 隔离容器就绪
                      </span>
                      <span>→</span>
                      <span className="inline-flex items-center gap-1">
                        <span className={cn('size-1.5 rounded-full', elapsed >= 2 ? 'animate-pulse bg-teal-500' : 'bg-zinc-400')} /> 执行脚本与生成文件
                      </span>
                      <span>→</span>
                      <span className="opacity-70">自动回传下载卡</span>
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
            {quotedMessage && (
              <div className="mb-2 flex items-start gap-2 rounded-xl border border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] px-3 py-2 text-[12px] text-[var(--coss-brand-fg)]">
                <Quote className="mt-0.5 size-3 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    引用{quotedMessage.role === 'user' ? '我的消息' : '栞汐的回复'}
                    {quotedMessage.atomId ? ` · ${quotedMessage.atomId.slice(0, 8)}` : ''}
                  </p>
                  <p className="mt-0.5 line-clamp-2 opacity-85">
                    {quotedMessage.text || '（媒体消息）'}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="取消引用"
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
                if (authDisabled || sending) return;
                event.preventDefault();
                if (!dragActive) setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragActive(false);
                if (authDisabled || sending) return;
                if (event.dataTransfer.files?.length) void addPendingFiles(event.dataTransfer.files);
              }}
              className={cn(
                'flex items-end gap-2 rounded-[14px] border bg-[var(--coss-input-bg)] p-2 transition-[border-color,box-shadow,background-color] duration-150 focus-within:border-[var(--coss-brand)] focus-within:ring-2 focus-within:ring-[var(--coss-ring)]',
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
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              >
                <Paperclip className="size-4" />
              </button>
              <button
                type="button"
                aria-label={recording ? '停止录音并转写' : '开始语音输入'}
                title={recording ? '停止录音并转写为文字' : '录音后将自动转写，不会直接发送'}
                disabled={sending || transcribing || authDisabled}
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
              <div className="min-w-0 flex-1">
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
                        <span className="truncate">{file.name}</span>
                        <span className="shrink-0 font-mono text-[11.5px] text-zinc-400">
                          {(file.size / 1024).toFixed(0)}KB
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${file.name}`}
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
                  disabled={authDisabled}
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
                  disabled={authDisabled || (!draft.trim() && pendingFiles.length === 0) || sending || recording || transcribing}
                  className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-[10px] bg-[var(--coss-brand)] px-4 text-[13px] font-medium text-[var(--coss-brand-btn-fg)] transition-[background-color,transform] duration-150 hover:bg-[var(--coss-brand-hover)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {sending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                  <span>发送</span>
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
                    <span className="text-teal-700 dark:text-teal-300">已识别到绘图/脚本需求，将自动调用隔离沙箱并返回产物</span>
                  </>
                ) : (
                  '支持自然语言对话、绘图、表格分析与记忆召回'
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
