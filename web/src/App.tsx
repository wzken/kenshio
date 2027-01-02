import * as React from 'react';
import { Toaster } from 'sonner';
import {
  ChevronRight,
  RotateCw,
  ShieldAlert,
} from 'lucide-react';
import { StudioLogin } from './components/StudioLogin';
import { ExtensionPanel } from './components/ExtensionPanel';
import { StudioNavigation, StudioTabs } from './components/StudioNavigation';
import { StudioUpdates } from './components/StudioUpdates';
import {
  applyPaletteToDocument,
  applyTextureModeToDocument,
  loadSavedPaletteId,
  loadSavedTextureMode,
  type TextureMode,
} from './lib/palettes';
import { ViewErrorBoundary } from './components/ViewErrorBoundary';
import { useApprovalsPolling } from './lib/use-approvals-polling';
import { useAuthSession } from './lib/use-auth-session';
import { useExtBridgeSse } from './lib/use-ext-bridge-sse';
import { useLogStream } from './lib/use-log-stream';
import { emitToast } from './lib/use-toast';
import { fetchScopes } from './lib/studio-api';
import { ConversationSelection } from './lib/use-scope-selection';
import { SAFE_SCOPE_KEY_RE as NAV_SCOPE_RE } from '../../src/ledger/scope-key.ts';
import {
  Button,
  Modal,
} from './components/ui/coss';
import {
  api,
  authHeaders,
  configActivationFailure,
  savePluginConfig,
  cn,
  errorCopy,
  resolveExtApiUrl,
} from './lib/utils';
import { wakePrefixExamples } from './lib/wake-prefix';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import {
  type AdminEntry,
  type ExtPageMeta,
  type ModelsPayload,
  type PluginItem,
  type StatusData,
  type SystemSettings,
} from './types';
// Only the shortcut listener is needed before the user opens search.
const CommandPalette = React.lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
);
const ModelsView = React.lazy(() =>
  import('./views/ModelsView').then((m) => ({ default: m.ModelsView })),
);
const PluginsView = React.lazy(() =>
  import('./views/PluginsView').then((m) => ({ default: m.PluginsView })),
);
const LogsView = React.lazy(() =>
  import('./views/LogsView').then((m) => ({ default: m.LogsView })),
);
const WebChatView = React.lazy(() =>
  import('./views/WebChatView').then((m) => ({ default: m.WebChatView })),
);
const ConversationView = React.lazy(() =>
  import('./views/ConversationView').then((m) => ({ default: m.ConversationView })),
);
const ObservabilityView = React.lazy(() =>
  import('./views/ObservabilityView').then((m) => ({ default: m.ObservabilityView })),
);
const TraceView = React.lazy(() =>
  import('./views/TraceView').then((m) => ({ default: m.TraceView })),
);
const SystemView = React.lazy(() =>
  import('./views/SystemView').then((m) => ({ default: m.SystemView })),
);
const ApprovalsView = React.lazy(() =>
  import('./views/ApprovalsView').then((m) => ({ default: m.ApprovalsView })),
);
const CognitiveView = React.lazy(() =>
  import('./views/CognitiveView').then((m) => ({ default: m.CognitiveView })),
);
const MediaVaultView = React.lazy(() =>
  import('./views/MediaVaultView').then((m) => ({ default: m.MediaVaultView })),
);
const OverviewView = React.lazy(() =>
  import('./views/OverviewView').then((m) => ({ default: m.OverviewView })),
);
const ConfigCenterView = React.lazy(() =>
  import('./views/ConfigCenterView').then((m) => ({ default: m.ConfigCenterView })),
);
const BotsView = React.lazy(() => import('./views/BotsView').then(m => ({ default: m.BotsView })));
const PersonaCenterView = React.lazy(() => import('./views/extensions/PersonaCenterView').then(m => ({ default: m.PersonaCenterView })));
const BuiltinExtensionView = React.lazy(() =>
  import('./views/extensions/BuiltinExtensionView').then((m) => ({ default: m.BuiltinExtensionView })),
);
import { resolveBuiltinViewKey } from './views/extensions/view-keys';

import {
  cognitiveTabs,
  memoryToolEnabled,
  memoryToolOf,
  partitionSidebarExtensions,
  PRIMARY_NAV_ITEMS,
  resolveRoute,
  SYSTEM_NAV_ITEM,
  WORKSPACE_SUB_TABS,
  type ExtPageDescriptor,
  type PrimaryNavId,
  type ResolvedRoute,
} from './navigation';
import type { ModelsTab } from './views/models/ModelsPage';

const DEFAULT_STATUS: StatusData = {
  version: '—',
  safeMode: false,
  nodeVersion: '',
  uptimeSec: 0,
  pages: [],
  routeOwners: [],
};

const DEFAULT_MODELS: ModelsPayload = {
  endpoints: { endpoints: [], roles: {} },
  catalog: {},
  overrides: {},
};

const DEFAULT_SYSTEM: SystemSettings = {
  timezone: 'Asia/Shanghai',
  hfMirror: '',
  httpProxy: '',
  noProxy: ['localhost', '127.0.0.1', '::1', '10.*', '192.168.*'],
  cacheMaxMb: 512,
  trustProxyHeaders: false,
  authRateLimit: { maxAttempts: 5, windowMs: 15 * 60_000 },
};

/**
 * 把「构造视图元素」这一步放进独立组件渲染：
 * `<ViewErrorBoundary>{renderWorkspaceRoute()}</ViewErrorBoundary>` 里直接调用函数，
 * 异常发生在 App 自身的 render 中，边界根本接不住（整页白屏）。包一层组件后，
 * 路由构造期的任何抛错都会走 ViewErrorBoundary 的降级 UI。
 */
function WorkspaceRouteContent({ render }: { render: () => React.ReactNode }) {
  // Local to this mounted workspace. Never put a conversation key in storage or a URL.
  const selection = React.useState('');
  return <ConversationSelection.Provider value={selection}>{render()}</ConversationSelection.Provider>;
}

function ViewLoading() {
  return (
    <div className="mx-auto max-w-6xl space-y-5 py-2">
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <div className="h-6 w-40 rounded-lg bg-[var(--coss-surface-subtle)] animate-pulse" />
          <div className="h-3.5 w-64 rounded-md bg-[var(--coss-surface-subtle)]/75 animate-pulse" />
        </div>
        <div className="h-8 w-24 rounded-xl bg-[var(--coss-surface-subtle)] animate-pulse" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-28 rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-4"
          >
            <div className="h-3.5 w-20 rounded bg-[var(--coss-surface-subtle)] animate-pulse" />
            <div className="mt-4 h-7 w-24 rounded-md bg-[var(--coss-surface-subtle)] animate-pulse" />
            <div className="mt-3 h-3 w-32 rounded bg-[var(--coss-surface-subtle)]/70 animate-pulse" />
          </div>
        ))}
      </div>
      <div className="h-64 rounded-[14px] border border-[var(--coss-border)] bg-[var(--coss-surface)]/80 animate-pulse" />
    </div>
  );
}

// 扩展页 → 宿主的跨页导航白名单：任何不在表里的 tab/lens 或非法 scopeKey/atomId 都丢弃。
const NAV_ATOM_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const NAV_LENSES = new Set(['space', 'flow', 'wm']);
const NAV_TABS = new Set(['cognitive', 'media']);

/** 读取本地置顶的外部扩展页（localStorage，失败回退空数组）。 */
function readPinnedExtensions(): string[] {
  try {
    const raw = localStorage.getItem('kenshio:pinned-ext-plugins');
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** 工作台和独立插件书签共用同一套路由校验。 */
function readInitialRoute(): ResolvedRoute {
  try {
    const raw = window.location.hash.replace(/^#/, '').trim();
    const [rawTab = '', ...tail] = raw.split('/');
    return resolveRoute(rawTab, tail.length ? tail.join('/') : undefined);
  } catch {
    /* 无 hash / 隐私模式：回退总览 */
  }
  return { nav: 'overview', subTab: 'dashboard' };
}

export default function App() {
  const [theme, setTheme] = React.useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('kenshio_theme');
      if (saved === 'dark' || saved === 'light') return saved;
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      return 'light';
    } catch {
      return 'light';
    }
  });
  const [paletteId, setPaletteId] = React.useState<string>(() => loadSavedPaletteId());
  const [textureMode, setTextureMode] = React.useState<TextureMode>(() => loadSavedTextureMode());

  React.useEffect(() => {
    applyPaletteToDocument(paletteId, theme, true, true);
  }, [paletteId, theme]);

  React.useEffect(() => {
    applyTextureModeToDocument(textureMode, true);
  }, [textureMode]);

  const [isDesktop, setIsDesktop] = React.useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true,
  );
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [collapsed, setCollapsed] = React.useState(() => {
    try { return localStorage.getItem('kenshio:sidebar-collapsed') === '1'; } catch { return false; }
  });
  const [pinnedExt, setPinnedExt] = React.useState<string[]>(() => readPinnedExtensions());
  const [activeRoute, setActiveRoute] = React.useState<ResolvedRoute>(() => readInitialRoute());
  const mainRef = React.useRef<HTMLElement>(null);
  const [activeExtPlugin, setActiveExtPlugin] = React.useState('');
  const [activeExtUrl, setActiveExtUrl] = React.useState('');
  /** 内置扩展视图的重载序号：点「重新加载」时重建组件而不重新签发令牌。 */
  const [extReloadSeq, setExtReloadSeq] = React.useState(0);
  /**
   * 扩展页 iframe 生命周期：loading 时显示骨架，ready 由 bridge 的 ready 消息点亮，
   * 5 秒内没 ready 则降级成可操作的中文报错（避免用户看到一片纯白无从下手）。
   */
  const [extFrameState, setExtFrameState] = React.useState<'idle' | 'loading' | 'ready' | 'timeout'>(
    'idle',
  );
  /** 正在签发令牌、尚未拿到 iframe URL 的扩展页（用于立即显示加载骨架而不是闪一下插件页）。 */
  const [pendingExt, setPendingExt] = React.useState<ExtPageMeta | null>(null);
  // 扩展页安全跨页导航（kenshio:navigate）：只接受白名单 tab/lens + 合法 scopeKey/atomId。
  const [cognitiveTarget, setCognitiveTarget] = React.useState<{
    scopeKey?: string;
    atomId?: string;
    seq: number;
  } | null>(null);
  const [mediaTarget, setMediaTarget] = React.useState<{ scopeKey?: string; seq: number } | null>(null);
  const [openWebchatSettings, setOpenWebchatSettings] = React.useState(false);
  React.useLayoutEffect(() => {
    if (activeRoute.nav === 'cognitive' && mainRef.current) mainRef.current.scrollTop = 0;
    if (activeRoute.nav !== 'cognitive' || activeRoute.subTab !== 'media') setMediaTarget(null);
    if (activeRoute.nav !== 'cognitive' || !NAV_LENSES.has(activeRoute.subTab)) setCognitiveTarget(null);
    if (activeRoute.nav !== 'extensions' || activeRoute.subTab !== 'installed') setOpenWebchatSettings(false);
  }, [activeRoute.nav, activeRoute.subTab, activeRoute.memoryTool]);
  const navigationSeqRef = React.useRef(0);

  const [status, setStatus] = React.useState<StatusData>(DEFAULT_STATUS);
  const [plugins, setPlugins] = React.useState<PluginItem[]>([]);
  const [pluginsLoading, setPluginsLoading] = React.useState(false);
  const [pluginsError, setPluginsError] = React.useState<string | null>(null);
  const [modelsData, setModelsData] = React.useState<ModelsPayload>(DEFAULT_MODELS);
  const [systemSettings, setSystemSettings] = React.useState<SystemSettings>(DEFAULT_SYSTEM);
  const [admins, setAdmins] = React.useState<AdminEntry[]>([]);
  const [cmdkOpen, setCmdkOpen] = React.useState(false);
  const [confirmModal, setConfirmModal] = React.useState<{
    title: string;
    description: string;
    confirmText: string;
    danger?: boolean;
    onConfirm: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = React.useState(false);

  const extFrameRef = React.useRef<HTMLIFrameElement | null>(null);
  // 扩展页一次性 bridge nonce：由 /ext-token 随 pathToken 一起下发，同时被服务端注入
  // iframe HTML 的 data-bridge-nonce。只有携带该 nonce 的 postMessage 才会被处理，
  // 因此 iframe 自导航到外部页面后（外部页拿不到 nonce）无法继续复用 bridge。
  const extBridgeNonceRef = React.useRef('');
  const extReadyTimerRef = React.useRef<number | null>(null);
  const activeExtPluginRef = React.useRef(activeExtPlugin);
  const themeRef = React.useRef(theme);

  React.useEffect(() => {
    activeExtPluginRef.current = activeExtPlugin;
  }, [activeExtPlugin]);

  React.useEffect(() => {
    themeRef.current = theme;
  }, [theme]);

  const clearExtReadyTimer = React.useCallback(() => {
    if (extReadyTimerRef.current !== null) {
      window.clearTimeout(extReadyTimerRef.current);
      extReadyTimerRef.current = null;
    }
  }, []);

  /**
   * 打开扩展页时启动 5 秒桥接看门狗：iframe 的 HTML 拿到 200 不代表内部脚本挂上了，
   * Vue 未挂载 / CSP 拦截 / 脚本报错都会表现为纯白。这里以 bridge 的 ready 消息为准，
   * 超时就把可操作的中文降级提示浮在画布上，而不是让用户对着白屏猜。
   */
  const armExtReadyTimer = React.useCallback(() => {
    clearExtReadyTimer();
    extReadyTimerRef.current = window.setTimeout(() => {
      extReadyTimerRef.current = null;
      setExtFrameState((prev) => (prev === 'loading' ? 'timeout' : prev));
    }, 5000);
  }, [clearExtReadyTimer]);

  React.useEffect(() => () => clearExtReadyTimer(), [clearExtReadyTimer]);

  const showToast = React.useCallback(
    (text: string, type: 'info' | 'error' | 'success' = 'info') => {
      emitToast(text, type);
    },
    [],
  );

  const postToFrame = React.useCallback((payload: Record<string, unknown>) => {
    const frame = extFrameRef.current;
    if (frame?.contentWindow) {
      // 宿主 → iframe 的消息同样携带 nonce：扩展页 bridge 会校验它，缺失/不匹配直接丢弃。
      frame.contentWindow.postMessage(
        { __kenshioHost: true, ...payload, nonce: extBridgeNonceRef.current },
        '*',
      );
    }
  }, []);

  const postContextToFrame = React.useCallback(
    (overrideTheme?: 'light' | 'dark', overridePlugin?: string) => {
      postToFrame({
        type: 'context',
        context: {
          theme: overrideTheme ?? themeRef.current,
          pluginName: overridePlugin ?? activeExtPluginRef.current,
        },
      });
    },
    [postToFrame],
  );

  const { closeAllExtSse, openExtSse, closeExtSse } = useExtBridgeSse({ postToFrame });

  // --- Realtime Log SSE Stream ---
  const { logs, setLogs, connectLogStream, disconnectLogStream } = useLogStream();

  const applyTheme = React.useCallback(
    (next: 'light' | 'dark') => {
      setTheme(next);
      try {
        localStorage.setItem('kenshio_theme', next);
      } catch {}
      document.documentElement.dataset.theme = next;
      document.documentElement.classList.toggle('dark', next === 'dark');
      postContextToFrame(next);
    },
    [postContextToFrame],
  );

  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    setIsDesktop(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  React.useEffect(() => {
    if (isDesktop && drawerOpen) setDrawerOpen(false);
  }, [drawerOpen, isDesktop]);

  React.useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!isDesktop && drawerOpen) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = prev;
      };
    }
    return undefined;
  }, [drawerOpen, isDesktop]);

  // --- Data Loaders ---
  const statusSeq = React.useRef(0);
  const loadStatus = React.useCallback(async () => {
    const seq = ++statusSeq.current;
    const data = await api<StatusData>('GET', '/api/status');
    if (seq !== statusSeq.current) return;
    setStatus({ ...DEFAULT_STATUS, ...data, pages: data.pages ?? [] });
  }, []);

  const loadPlugins = React.useCallback(async () => {
    setPluginsLoading(true);
    setPluginsError(null);
    try {
      const data = await api<{ plugins?: PluginItem[] }>('GET', '/api/plugins');
      setPlugins(data.plugins ?? []);
    } catch (err) {
      const message = err instanceof Error ? err.message : '加载插件列表失败';
      setPluginsError(message);
      throw err;
    } finally {
      setPluginsLoading(false);
    }
  }, []);

  const loadModels = React.useCallback(async () => {
    const data = await api<ModelsPayload>('GET', '/api/models');
    setModelsData({
      endpoints: {
        endpoints: data.endpoints?.endpoints ?? [],
        roles: data.endpoints?.roles ?? {},
        embedProfiles: data.endpoints?.embedProfiles,
      },
      catalog: data.catalog ?? {},
      overrides: data.overrides ?? {},
    });
  }, []);

  const loadSystem = React.useCallback(async () => {
    const data = await api<{ settings?: SystemSettings }>('GET', '/api/system');
    if (data.settings) {
      setSystemSettings({ ...DEFAULT_SYSTEM, ...data.settings });
    }
  }, []);

  const loadAdmins = React.useCallback(async () => {
    const data = await api<{ admins?: AdminEntry[] }>('GET', '/api/admins');
    setAdmins(data.admins ?? []);
  }, []);

  const bootstrap = React.useCallback(async () => {
    await Promise.allSettled([
      loadStatus(),
      loadPlugins(),
      loadModels(),
      loadSystem(),
      loadAdmins(),
    ]);
    connectLogStream();
  }, [
    loadStatus,
    loadPlugins,
    loadModels,
    loadSystem,
    loadAdmins,
    connectLogStream,
  ]);

  const handleSessionEnded = React.useCallback(() => {
    setCmdkOpen(false);
    setPluginsLoading(false);
    setPluginsError(null);
    closeAllExtSse();
    disconnectLogStream();
  }, [closeAllExtSse, disconnectLogStream]);

  const auth = useAuthSession({ onAuthenticated: bootstrap, onSessionEnded: handleSessionEnded });
  const { authChecked, authenticated, authDisabled, logout } = auth;

  React.useEffect(() => {
    if (!authChecked || !authenticated) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdkOpen(open => !open);
      } else if (event.key === 'Escape') {
        setCmdkOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authChecked, authenticated]);

  React.useEffect(() => {
    if (!authenticated || activeRoute.nav !== 'overview') return;
    let active = true;
    function refresh() {
      if (!document.hidden) void loadStatus().catch(() => {
        if (active) setStatus(previous => ({ ...previous, connections: undefined }));
      });
    }
    refresh();
    const interval = window.setInterval(refresh, 15_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { active = false; window.clearInterval(interval); document.removeEventListener('visibilitychange', refresh); };
  }, [authenticated, activeRoute.nav, loadStatus]);

  const {
    approvals,
    approvalsError,
    approvalsLoading,
    decidingApprovalId,
    loadApprovals,
    decideApproval,
  } = useApprovalsPolling({ authenticated, showToast });

  const extOpenSeqRef = React.useRef(0);
  React.useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!document.querySelector('[data-config-dirty="true"]')) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const confirmDiscard = React.useCallback((leave: () => void) => {
    if (!document.querySelector('[data-config-dirty="true"]')) return leave();
    setConfirmModal({ title: '放弃未保存的修改？', description: '离开此页面后，未保存的配置将丢失。',
      confirmText: '放弃并离开', danger: true, onConfirm: leave });
  }, []);
  const changeRoute = React.useCallback(
    (nav: PrimaryNavId, subTab?: string) => {
      extOpenSeqRef.current += 1;
      extBridgeNonceRef.current = '';
      closeAllExtSse();
      clearExtReadyTimer();
      setExtFrameState('idle');
      setPendingExt(null);
      setActiveExtPlugin('');
      setActiveExtUrl('');
      setDrawerOpen(false);
      let nextSubTab = subTab ?? WORKSPACE_SUB_TABS[nav][0]?.id ?? 'default';
      // observability 记住上次停留的 Tab（无显式目的一律回到上次位置）。
      if (nav === 'observability' && !subTab) {
        try {
          const remembered = localStorage.getItem('kenshio:last-obs-tab');
          if (remembered && WORKSPACE_SUB_TABS.observability.some((item) => item.id === remembered)) {
            nextSubTab = remembered;
          }
        } catch {
          /* 隐私模式：忽略 */
        }
      }
      setActiveRoute(nav === 'cognitive' ? resolveRoute(nav, nextSubTab) : { nav, subTab: nextSubTab });
      if (nav === 'overview' && nextSubTab === 'approvals') void loadApprovals();
      if ((nav === 'config' || nav === 'bots' || nav === 'extensions' || nav === 'cognitive') && plugins.length === 0 && !pluginsLoading) {
        void loadPlugins().catch(() => {});
      }
    },
    [clearExtReadyTimer, closeAllExtSse, loadApprovals, loadPlugins, plugins.length, pluginsLoading],
  );

  const selectNav = React.useCallback((nav: PrimaryNavId, subTab?: string) => {
    const keepDraft = nav === activeRoute.nav && (nav === 'config' || nav === 'bots'
      || (nav === 'cognitive' && activeRoute.subTab === 'memory' && subTab === 'memory'));
    if (keepDraft) changeRoute(nav, subTab);
    else confirmDiscard(() => changeRoute(nav, subTab));
  }, [activeRoute.nav, activeRoute.subTab, changeRoute, confirmDiscard]);

  // --- Sandboxed Extension Bridge Message Handler ---

  React.useEffect(() => {
    const handleBridgeMessage = async (ev: MessageEvent) => {
      const frame = extFrameRef.current;
      if (!frame || ev.source !== frame.contentWindow) return;
      const msg = ev.data;
      if (!msg || msg.__kenshioBridge !== true) return;
      // F6：只接受携带当前 iframe 一次性 nonce 的消息。iframe 自导航到外部页面后，
      // 外部页不知道 nonce，伪造消息会被这里丢弃（fail-closed，不回复任何内容）。
      if (!extBridgeNonceRef.current || msg.nonce !== extBridgeNonceRef.current) return;

      if (msg.type === 'ready') {
        setExtFrameState('ready');
        clearExtReadyTimer();
        postContextToFrame();
        return;
      }

      if (msg.type === 'kenshio:navigate') {
        // 只接受同源 iframe（上面已校验 source）+ 一次性 nonce + 白名单负载。
        const payload = msg.payload;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
        const target = payload as Record<string, unknown>;
        const tab = typeof target.tab === 'string' && NAV_TABS.has(target.tab) ? target.tab : '';
        if (!tab) return;
        const lens = typeof target.lens === 'string' && NAV_LENSES.has(target.lens)
          ? (target.lens as 'space' | 'flow' | 'wm')
          : undefined;
        const scopeKey = typeof target.scopeKey === 'string' && NAV_SCOPE_RE.test(target.scopeKey)
          ? target.scopeKey
          : undefined;
        const atomId = typeof target.atomId === 'string' && NAV_ATOM_RE.test(target.atomId)
          ? target.atomId
          : undefined;
        const subTab = tab === 'cognitive' ? lens ?? 'space' : 'media';
        if (!cognitiveTabs(status.routeOwners).some((item) => item.id === subTab)) return;
        const seq = ++navigationSeqRef.current;
        if (tab === 'cognitive') {
          setCognitiveTarget({
            ...(scopeKey ? { scopeKey } : {}),
            ...(atomId ? { atomId } : {}),
            seq,
          });
        } else {
          setMediaTarget({ ...(scopeKey ? { scopeKey } : {}), seq });
        }
        selectNav('cognitive', subTab === 'space' && atomId ? 'space/graph' : subTab);
        return;
      }

      const extPlugin = activeExtPluginRef.current;

      if (msg.type === 'scopes') {
        try {
          const data = { scopes: await fetchScopes() };
          postToFrame({ type: 'response', id: msg.id, ok: true, data });
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'api') {
        try {
          const url = resolveExtApiUrl(extPlugin, msg.subPath);
          const data = await api(msg.method || 'GET', url, msg.body, {
            'X-Kenshio-Ext-Plugin': extPlugin,
          });
          postToFrame({ type: 'response', id: msg.id, ok: true, data });
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'plugin_config') {
        try {
          const [plugins, models] = await Promise.all([
            api<{ plugins: PluginItem[] }>('GET', '/api/plugins'),
            api<ModelsPayload>('GET', '/api/models'),
          ]);
          const entry = plugins.plugins.find((p) => p.id === extPlugin || p.name === extPlugin || p.file === extPlugin);
          if (!entry) throw new Error('找不到当前插件的配置项');
          const enabled = new Set(
            (models.endpoints?.endpoints ?? []).filter((e) => e.enabled !== false).map((e) => e.id),
          );
          const options = Object.values(models.catalog ?? {})
            .filter((m) => enabled.size === 0 || enabled.has(m.endpointId))
            .map((m) => ({
              uid: m.uid,
              label: `${m.endpointId} · ${m.modelId}`,
              vision: Boolean(m.capabilities?.vision),
            }))
            .sort((a, b) => a.label.localeCompare(b.label));
          postToFrame({ type: 'response', id: msg.id, ok: true, data: { config: entry.config ?? {}, models: options } });
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'plugin_config_save') {
        try {
          const plugins = await api<{ plugins: PluginItem[] }>('GET', '/api/plugins');
          const entry = plugins.plugins.find((p) => p.id === extPlugin || p.name === extPlugin || p.file === extPlugin);
          if (!entry) throw new Error('找不到当前插件的配置项');
          const patch = msg.patch && typeof msg.patch === 'object' ? (msg.patch as Record<string, unknown>) : {};
          const res = await savePluginConfig('POST', `/api/plugins/${encodeURIComponent(entry.file || entry.id)}/config`, {
            config: { ...entry.config, ...patch },
          });
          if (res.activationFailed) {
            postToFrame({ type: 'response', id: msg.id, ok: false, error: configActivationFailure(res) });
          } else {
            postToFrame({ type: 'response', id: msg.id, ok: true, data: res });
          }
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'upload') {
        try {
          const file = msg.file;
          if (!(file instanceof Blob)) throw new Error('上传内容不是文件');
          const url = resolveExtApiUrl(extPlugin, msg.subPath);
          const res = await fetch(url, {
            method: 'POST',
            body: file,
            headers: authHeaders({
              'Content-Type': 'application/octet-stream',
              'X-Kenshio-Ext-Plugin': extPlugin,
            }),
          });
          if (res.status === 401) {
            window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
            throw new Error('登录已过期');
          }
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          postToFrame({ type: 'response', id: msg.id, ok: true, data });
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'download') {
        try {
          const url = resolveExtApiUrl(extPlugin, msg.subPath);
          const res = await fetch(url, {
            method: 'GET',
            headers: authHeaders({ 'X-Kenshio-Ext-Plugin': extPlugin }),
          });
          if (res.status === 401) {
            window.dispatchEvent(new CustomEvent('kenshio:unauthorized'));
            throw new Error('登录已过期');
          }
          if (!res.ok) {
            const errData = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(errData.error || `HTTP ${res.status}`);
          }
          // 部分 Chromium/沙箱环境下 res.blob() 对 >10MB 响应会 ERR_FAILED；
          // 先读成 ArrayBuffer 再包 Blob，大表情包/记忆备份也能稳定下载。
          const buf = await res.arrayBuffer();
          const blob = new Blob([buf], { type: res.headers.get('content-type') || 'application/octet-stream' });
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = objUrl;
          const fallbackName =
            String(msg.subPath || 'download').split(/[?#]/, 1)[0].split('/').pop() || 'download';
          a.download =
            typeof msg.filename === 'string' && msg.filename.trim()
              ? msg.filename.trim()
              : fallbackName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000);
          postToFrame({ type: 'response', id: msg.id, ok: true, data: { ok: true, filename: a.download } });
        } catch (e: unknown) {
          postToFrame({ type: 'response', id: msg.id, ok: false, error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'sse_open') {
        try {
          const url = resolveExtApiUrl(extPlugin, msg.subPath);
          openExtSse(msg.subId, url, extPlugin);
        } catch (e: unknown) {
          postToFrame({ type: 'sse', subId: msg.subId, event: 'error', error: errorMessage(e) });
        }
        return;
      }

      if (msg.type === 'sse_close') {
        closeExtSse(msg.subId);
      }
    };

    window.addEventListener('message', handleBridgeMessage);
    return () => window.removeEventListener('message', handleBridgeMessage);
  }, [
    clearExtReadyTimer,
    selectNav,
    status.routeOwners,
    closeExtSse,
    openExtSse,
    postContextToFrame,
    postToFrame,
  ]);

  const selectSubTab = React.useCallback(
    (subTab: string) => selectNav(activeRoute.nav, subTab),
    [activeRoute.nav, selectNav],
  );

  /** WebChat 动作卡片只允许跳到已注册的工作台路由。 */
  const navigateFromChat = React.useCallback(
    (nav: string, subTab: string) => {
      if (!Object.hasOwn(WORKSPACE_SUB_TABS, nav)) return;
      const workspace = nav as PrimaryNavId;
      if (subTab && !WORKSPACE_SUB_TABS[workspace].some((item) => item.id === subTab)) return;
      selectNav(workspace, subTab || undefined);
    },
    [selectNav],
  );

  const openExtensionNow = React.useCallback(
    async (pg: ExtPageMeta) => {
      const route = resolveRoute(`ext:${pg.pluginName}`);
      if (!route.extPlugin) {
        changeRoute(route.nav, route.subTab);
        return;
      }
      closeAllExtSse();
      clearExtReadyTimer();
      if (resolveBuiltinViewKey(pg)) {
        extOpenSeqRef.current += 1;
        setPendingExt(null);
        setActiveExtPlugin(pg.pluginName);
        setActiveExtUrl('');
        setExtFrameState('ready');
        setActiveRoute(route);
        setDrawerOpen(false);
        setExtReloadSeq((seq) => seq + 1);
        return;
      }
      setExtFrameState('loading');
      setPendingExt(pg);
      const seq = ++extOpenSeqRef.current;
      try {
        const data = await api<{ url: string; bridgeNonce?: string }>(
          'POST',
          `/api/plugins/${encodeURIComponent(pg.pluginName)}/ext-token`,
        );
        if (seq !== extOpenSeqRef.current) return;
        // 先同步写入 nonce ref，再切换 iframe src：避免 iframe 的 ready 消息先到时
        // host 还没拿到 nonce 而丢弃它（ready 被丢弃会导致扩展页一直拿不到主题/配置）。
        extBridgeNonceRef.current = typeof data.bridgeNonce === 'string' ? data.bridgeNonce : '';
        setActiveExtPlugin(pg.pluginName);
        // 带一次自增序号：点「重新加载」时 URL 必须变化，否则同源同 URL 的 iframe 不会重新导航，
        // 超时降级状态就永远恢复不了（实测踩过）。
        setActiveExtUrl(
          `${data.url}?theme=${encodeURIComponent(themeRef.current)}&_r=${seq}`,
        );
        setPendingExt(null);
        setActiveRoute(route);
        setDrawerOpen(false);
        armExtReadyTimer();
      } catch (e: unknown) {
        if (seq !== extOpenSeqRef.current) return;
        setPendingExt(null);
        setExtFrameState('timeout');
        showToast(errorCopy('打开扩展页失败', '请确认插件已启用，刷新后重试', e), 'error');
      }
    },
    [armExtReadyTimer, changeRoute, clearExtReadyTimer, closeAllExtSse, showToast],
  );

  const openExtension = React.useCallback((pg: ExtPageMeta) => {
    confirmDiscard(() => { void openExtensionNow(pg); });
  }, [confirmDiscard, openExtensionNow]);

  /** 重新加载当前扩展页：重新签发一次性令牌，等价于"关掉重开"。 */
  const reloadActiveExtension = React.useCallback(() => {
    const pg = status.pages.find((page) => page.pluginName === activeExtPlugin);
    if (!pg) return;
    if (resolveBuiltinViewKey(pg)) {
      setExtFrameState('ready');
      setExtReloadSeq((seq) => seq + 1);
      return;
    }
    void openExtension(pg);
  }, [activeExtPlugin, openExtension, status.pages]);

  const openExtensionByName = React.useCallback(
    (pluginName: string) => {
      const pg = status.pages.find((p) => p.pluginName === pluginName);
      if (pg) {
        void openExtension(pg);
      } else {
        showToast('该插件没有独立扩展页，请到「插件与模块」管理它的配置', 'info');
      }
    },
    [status.pages, openExtension, showToast],
  );



  // Keep standalone extension bookmarks stable after navigation and refresh.
  const activeHash = activeRoute.extPlugin && /^[a-zA-Z0-9_.-]+$/.test(activeRoute.extPlugin)
    ? `#ext:${activeRoute.extPlugin}` : `#${activeRoute.nav}/${activeRoute.subTab}${activeRoute.memoryTool ? `/${activeRoute.memoryTool}` : ''}`;
  React.useEffect(() => {
    try {
      window.history.replaceState(null, '', activeHash);
    } catch {
      /* 无 history 权限：导航仍可用 */
    }
  }, [activeHash]);

  React.useEffect(() => {
    const followBookmark = () => {
      const next = readInitialRoute();
      // Restore the current URL until the user accepts any discard prompt.
      window.history.replaceState(null, '', activeHash);
      if (next.extPlugin) openExtensionByName(next.extPlugin);
      else selectNav(next.nav, next.memoryTool ? `space/${next.memoryTool}` : next.subTab);
    };
    window.addEventListener('hashchange', followBookmark);
    return () => window.removeEventListener('hashchange', followBookmark);
  }, [activeHash, openExtensionByName, selectNav]);

  // observability 记住上次停留的 Tab。
  React.useEffect(() => {
    if (activeRoute.nav !== 'observability') return;
    try {
      localStorage.setItem('kenshio:last-obs-tab', activeRoute.subTab);
    } catch {
      /* 隐私模式：忽略 */
    }
  }, [activeRoute.nav, activeRoute.subTab]);

  // 独立插件书签：登录后打开对应扩展页（页面尚未注册时等下一次 status 刷新）。
  React.useEffect(() => {
    if (!authenticated || !activeRoute.extPlugin || activeExtPlugin) return;
    const pg = status.pages.find((item) => item.pluginName === activeRoute.extPlugin);
    if (pg) void openExtension(pg);
  }, [authenticated, activeExtPlugin, activeRoute.extPlugin, status.pages, openExtension]);

  // 外部扩展区置顶列表持久化。
  const togglePinExtension = React.useCallback((pluginName: string, removeOnly = false) => {
    setPinnedExt((prev) => {
      if (removeOnly && !prev.includes(pluginName)) return prev;
      const next = prev.includes(pluginName)
        ? prev.filter((item) => item !== pluginName)
        : [...prev, pluginName];
      try {
        localStorage.setItem('kenshio:pinned-ext-plugins', JSON.stringify(next));
      } catch {
        /* 隐私模式：仅本次会话生效 */
      }
      return next;
    });
  }, []);


  // --- Core Lifecycle & Update Actions ---
  const restartBot = async () => {
    setConfirmModal({
      title: '确认重启整机？',
      description: '控制台与聊天会中断约数十秒，正在进行的对话会在重启后自动恢复。',
      confirmText: '确认重启',
      danger: true,
      onConfirm: async () => {
        try {
          await api('POST', '/api/system/restart');
          showToast('已发送重启指令，服务会在数十秒内恢复', 'info');
        } catch (e: unknown) {
          showToast(errorCopy('重启请求发送失败', '请稍后重试，或到「系统设置」手动重启', e), 'error');
        }
      },
    });
  };

  const clearLogs = async () => {
    try {
      await api('DELETE', '/api/logs');
    } catch {
      // Fallback to clearing client view even if server log clear isn't available
    }
    setLogs([]);
    showToast('日志已清空', 'info');
  };

  const reloadModelsAndStatus = React.useCallback(async () => {
    await Promise.allSettled([loadModels(), loadStatus()]);
  }, [loadModels, loadStatus]);

  // The installer needs to distinguish a successful write followed by a stale
  // listing from an installation failure. Keep best-effort sync for other pages.
  const refreshPluginManager = React.useCallback(async () => {
    await Promise.all([loadPlugins(), loadStatus()]);
  }, [loadPlugins, loadStatus]);

  const reloadSystemAndAdmins = React.useCallback(async () => {
    await Promise.all([loadSystem(), loadAdmins(), loadStatus()]);
  }, [loadSystem, loadAdmins, loadStatus]);

  // 外部扩展页描述符：完全由插件元数据（title/icon）驱动，不再按插件 ID 硬编码图标。
  const extPageDescriptors = React.useMemo<ExtPageDescriptor[]>(
    () =>
      status.pages.map((pg) => ({
        pluginName: pg.pluginName,
        title: pg.title,
        url: '',
        hiddenInSidebar: pg.group === 'cognitive',
        ...(pg.icon ? { icon: pg.icon } : {}),
      })),
    [status.pages],
  );
  const { pinned: pinnedExtPages, collapsible: collapsibleExtPages } = React.useMemo(
    () => partitionSidebarExtensions(extPageDescriptors, pinnedExt),
    [extPageDescriptors, pinnedExt],
  );
  const navBadges = React.useMemo(
    () => ({
      pendingApprovals: approvals.length,
      failedPlugins: plugins.filter((plugin) => plugin.status === 'failed').length,
    }),
    [approvals.length, plugins],
  );
  const isCompactRail = isDesktop && (collapsed || activeRoute.nav === 'chat');
  // 进入聊天沉浸模式前的页面：点「返回导航」恢复，而不是永远回总览。
  const lastNonChatRouteRef = React.useRef<ResolvedRoute>({ nav: 'overview', subTab: 'dashboard' });
  React.useEffect(() => {
    if (activeRoute.nav !== 'chat') lastNonChatRouteRef.current = activeRoute;
  }, [activeRoute]);
  const returnFromChat = React.useCallback(() => {
    setActiveRoute(lastNonChatRouteRef.current);
    setDrawerOpen(false);
  }, []);

  const toggleSidebar = React.useCallback(() => {
    if (!isDesktop) { setDrawerOpen(value => !value); return; }
    if (activeRoute.nav === 'chat') { returnFromChat(); return; }
    try { localStorage.setItem('kenshio:sidebar-collapsed', collapsed ? '0' : '1'); } catch { /* tab only */ }
    setCollapsed(!collapsed);
  }, [activeRoute.nav, collapsed, isDesktop, returnFromChat]);
  const currentTitle = React.useMemo(() => {
    const extPage = extPageDescriptors.find((pg) => pg.pluginName === activeExtPlugin);
    if (activeExtPlugin && extPage) return extPage.title;
    const navMeta = [...PRIMARY_NAV_ITEMS, SYSTEM_NAV_ITEM].find((item) => item.id === activeRoute.nav);
    return navMeta?.label ?? 'Kenshio';
  }, [activeExtPlugin, activeRoute.nav, extPageDescriptors]);

  const activeBuiltinView = React.useMemo(() => {
    const page = status.pages.find((item) => item.pluginName === activeExtPlugin);
    return page ? resolveBuiltinViewKey(page) : null;
  }, [activeExtPlugin, status.pages]);

  /**
   * 扩展页外壳元数据：令牌签发中（pendingExt）也要立即渲染出顶部条 + 加载骨架，
   * 避免「点了没反应」或者先闪回插件页再跳转。
   */
  const extShell = React.useMemo<ExtPageMeta | null>(() => {
    if (pendingExt) return pendingExt;
    if (!activeExtPlugin) return null;
    const page = status.pages.find((item) => item.pluginName === activeExtPlugin);
    return page ?? { pluginName: activeExtPlugin, title: currentTitle };
  }, [activeExtPlugin, currentTitle, pendingExt, status.pages]);

  // 工作区内容路由：一级 nav + 二级 subTab 决定渲染哪一页。
  const memoryAvailable = status.routeOwners.includes('conversation-core');
  const longTermMode = status.memoryMode ?? 'off';
  const proactiveAvailable = status.routeOwners.includes('proactive-runtime');
  const memoryManagement = status.routeOwners.includes('memory-system');
  const workspaceTabs = (nav: PrimaryNavId) => nav === 'cognitive' ? cognitiveTabs(status.routeOwners) : WORKSPACE_SUB_TABS[nav].filter((tab) => {
    if (nav === 'chat') return status.routeOwners.includes('ext-webchat');
    if (nav === 'observability' && tab.id === 'conversations') return memoryAvailable && !authDisabled;
    if (nav === 'observability' && tab.id !== 'logs') return status.routeOwners.includes('ext-observability');
    if (nav === 'system' && tab.id === 'security') return status.routeOwners.includes('ext-maintenance');
    if (nav === 'system' && tab.id === 'maintenance') return !authDisabled || status.routeOwners.includes('ext-maintenance');
    return true;
  });

  const renderWorkspaceRoute = () => {
    const { nav } = activeRoute;
    const allowed = workspaceTabs(nav);
    const subTab = allowed.some((tab) => tab.id === activeRoute.subTab) ? activeRoute.subTab : allowed[0]?.id;
    if (!subTab) return null;
    if (nav === 'overview') {
      if (subTab === 'approvals') {
        return (
          <ApprovalsView
            approvals={approvals}
            error={approvalsError}
            loading={approvalsLoading}
            decidingId={decidingApprovalId}
            onRefresh={() => void loadApprovals()}
            onDecide={(requestId, allow) => void decideApproval(requestId, allow)}
          />
        );
      }
      return (
        <OverviewView
          status={status}
          plugins={plugins}
          modelsData={modelsData}
          onNavigate={selectNav}
          onOpenExt={(pg) => void openExtension(pg)}
          onRestart={restartBot}
        />
      );
    }
    if (nav === 'chat') {
      const pipeline = plugins.find((plugin) => plugin.name === 'pipeline' || plugin.id === 'pipeline');
      const { chatPrefix, groupWakePrefixRequired, privateWakePrefixRequired } = wakePrefixExamples(pipeline?.config);
      return (
        <WebChatView
          showToast={showToast}
          chatPrefix={chatPrefix}
          groupWakePrefixRequired={groupWakePrefixRequired}
          privateWakePrefixRequired={privateWakePrefixRequired}
          onNavigate={navigateFromChat}
          authDisabled={authDisabled}
          approvals={approvals}
          decidingApprovalId={decidingApprovalId}
          onDecideApproval={decideApproval}
          onRefreshApprovals={() => void loadApprovals({ silent: true })}
        />
      );
    }
    if (nav === 'bots') {
      return <BotsView plugins={plugins} onReloadPlugins={refreshPluginManager} showToast={showToast} />;
    }
    if (nav === 'config' || (nav === 'cognitive' && subTab === 'memory')) {
      return (
        <ConfigCenterView
          key={nav}
          subTab={subTab}
          plugins={plugins}
          memoryMode={status.memoryMode}
          routeOwners={status.routeOwners}
          pluginsLoading={pluginsLoading}
          pluginsError={pluginsError}
          modelsData={modelsData}
          onReloadPlugins={refreshPluginManager}
          onOpenExtByName={openExtensionByName}
          onNavigate={selectNav}
          onRestart={restartBot}
          onConfigSaved={loadSystem}
          showToast={showToast}
        />
      );
    }
    if (nav === 'models') {
      // 二级 Tab 与页面一一对应，页面内部不再有第二层 Tab（providers / routing / embedding / catalog）。
      const modelsTab: ModelsTab =
        subTab === 'routing' || subTab === 'embedding' || subTab === 'catalog'
          ? subTab
          : 'providers';
      return (
        <ModelsView
          key={modelsTab}
          modelsData={modelsData}
          onReload={reloadModelsAndStatus}
          showToast={showToast}
          tab={modelsTab}
        />
      );
    }
    if (nav === 'cognitive') {
      if (subTab === 'personas') return <PersonaCenterView models={modelsData} owners={status.routeOwners} connections={status.connections} />;
      if (subTab === 'media') {
        return (
          <MediaVaultView
            theme={theme}
            memoryAvailable={memoryAvailable}
            initialScopeKey={mediaTarget?.scopeKey}
            navigationSeq={mediaTarget?.seq ?? 0}
          />
        );
      }
      const lens = subTab === 'wm' || subTab === 'flow' ? subTab : 'space';
      return (
        <CognitiveView
          theme={theme}
          memoryAvailable={memoryAvailable}
          memoryManagement={memoryManagement}
          longTermMode={longTermMode}
          proactiveAvailable={proactiveAvailable}
          activeLens={lens}
          memoryTool={activeRoute.memoryTool}
          onToolChange={tool => selectSubTab(tool ? `space/${tool}` : 'space')}
          webchatAvailable={status.routeOwners.includes('ext-webchat')}
          onSaved={() => { void refreshPluginManager().catch(() => showToast('读取新设置失败，请刷新控制台。', 'error')); }}
          onBackup={status.routeOwners.includes('ext-maintenance') ? () => selectNav('system', 'maintenance') : undefined}
          onNavigate={next => {
            if (next === 'webchat') { setOpenWebchatSettings(true); selectNav('extensions', 'installed'); }
            else if (next === 'models') selectNav('models', 'providers');
            else if (next === 'chat') {
              if (status.routeOwners.includes('ext-webchat')) selectNav('chat');
              else selectNav('extensions', 'installed');
            } else if (allowed.some(tab => tab.id === next)) selectSubTab(next);
          }}
          initialScopeKey={cognitiveTarget?.scopeKey}
          focusAtomId={cognitiveTarget?.atomId}
          navigationSeq={cognitiveTarget?.seq ?? 0}
        />
      );
    }
    if (nav === 'extensions') {
      return (
        <PluginsView
          plugins={plugins}
          openWebchatSettings={openWebchatSettings}
          onWebchatSettingsOpened={() => setOpenWebchatSettings(false)}
          version={status.version}
          modelsData={modelsData}
          extPages={status.pages}
          onReload={refreshPluginManager}
          onRemoved={id => togglePinExtension(id, true)}
          onOpenExt={(id) => {
            const route = resolveRoute(`ext:${id}`);
            if (route.extPlugin) openExtensionByName(route.extPlugin);
            else selectNav(route.nav, route.subTab);
          }}
          showToast={showToast}
          subTab={subTab}
        />
      );
    }
    if (nav === 'observability') {
      if (subTab === 'conversations') return <ConversationView connections={status.connections} />;
      if (subTab === 'logs') {
        return (
          <LogsView
            logs={logs}
            onClearLogs={clearLogs}
            showToast={showToast}
          />
        );
      }
      if (subTab === 'trace') return <TraceView showToast={showToast} />;
      return <ObservabilityView />;
    }
    return (
      <SystemView
        key={subTab}
        systemSettings={systemSettings}
        admins={admins}
        status={status}
        onReload={reloadSystemAndAdmins}
        onShowUpdates={authDisabled ? undefined : () => selectSubTab('maintenance')}
        showToast={showToast}
        subTab={subTab}
        paletteId={paletteId}
        theme={theme}
        textureMode={textureMode}
        onSelectPalette={setPaletteId}
        onToggleTheme={applyTheme}
        onChangeTextureMode={setTextureMode}
      />
    );
  };

  return (
    <div className="kenshio-shell-bg h-dvh flex flex-col overflow-hidden text-[var(--coss-text)]">
      {/* Persistent Safe Mode Warning Banner */}
      {status.safeMode && (
        <div className="z-50 flex flex-wrap items-center justify-between gap-2 bg-rose-600 px-4 py-2 text-[13px] font-medium text-white shadow-sm">
          <div className="flex items-center gap-2">
            <ShieldAlert className="size-4 shrink-0" />
            <span>
              安全模式已激活：已跳过加载业务插件，仅运行核心底座。排查修复后请点击整机重启恢复。
            </span>
          </div>
          <button
            type="button"
            onClick={() => void restartBot()}
            className="inline-flex items-center gap-1 rounded-lg bg-white/20 px-2.5 py-1 text-[13px] font-semibold hover:bg-white/30 transition-colors cursor-pointer"
          >
            <RotateCw className="size-3" />
            整机重启
          </button>
        </div>
      )}

      {/* Unified Sonner Toast Center */}
      <Toaster
        position="top-right"
        theme={theme}
        closeButton
        toastOptions={{
          style: {
            borderRadius: '12px',
            fontSize: '13px',
            border: theme === 'dark' ? '1px solid rgba(255,255,255,0.1)' : '1px solid rgba(15,23,42,0.1)',
            background: theme === 'dark' ? 'rgba(20,22,26,0.95)' : 'rgba(255,255,255,0.96)',
            color: theme === 'dark' ? '#f2f3f5' : '#111318',
            boxShadow: theme === 'dark'
              ? '0 14px 32px -10px rgba(0,0,0,0.65)'
              : '0 10px 26px -8px rgba(15,23,42,0.12)',
          },
        }}
      />

      {/* Global Command Palette (Cmd/Ctrl + K) */}
      {authChecked && authenticated && cmdkOpen && (
        <ViewErrorBoundary onError={() => {
          setCmdkOpen(false);
          showToast('命令面板加载失败，请刷新控制台后重试', 'error');
        }}>
          <React.Suspense fallback={<div className="fixed inset-x-0 top-[12vh] z-[70] text-center" role="status">正在加载命令面板…</div>}>
            <CommandPalette
              onOpenChange={setCmdkOpen}
              theme={theme}
              pages={status.pages}
              isWorkspaceRouteAvailable={(nav, subTab) => {
                const tool = nav === 'cognitive' && memoryToolOf(subTab);
                if (tool) return memoryAvailable && memoryToolEnabled(tool, memoryManagement, proactiveAvailable);
                return subTab ? workspaceTabs(nav).some((tab) => tab.id === subTab) : workspaceTabs(nav).length > 0;
              }}
              pendingApprovals={approvals.length}
              onNavigate={(nav, subTab) => selectNav(nav, subTab)}
              onOpenExt={(pg) => void openExtension(pg)}
              onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
              onRestart={() => void restartBot()}
            />
          </React.Suspense>
        </ViewErrorBoundary>
      )}

      {(!authChecked || !authenticated) && <StudioLogin auth={auth} dark={theme === 'dark'}
        toggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')} />}

      {/* Authenticated Console Shell */}
      {authChecked && authenticated && (
        <div className="studio-frame" data-compact={isCompactRail}>
          <StudioUpdates enabled={!authDisabled}>
          <StudioNavigation route={activeRoute} activeExtension={activeExtPlugin} title={currentTitle}
            compact={isCompactRail} drawer={drawerOpen} desktop={isDesktop} dark={theme === 'dark'}
            safeMode={status.safeMode} version={status.version} canLogout={!authDisabled} badges={navBadges}
            pinned={pinnedExtPages} extensions={collapsibleExtPages} available={(id) => workspaceTabs(id).length > 0}
            navigate={selectNav} openExtension={openExtensionByName} pin={togglePinExtension}
            toggleSidebar={toggleSidebar} returnFromChat={returnFromChat} openSearch={() => setCmdkOpen(true)}
            toggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')} logout={() => confirmDiscard(() => void logout())} />
          <div className="studio-board" inert={drawerOpen}>
            {/* Pending Approval Alert Banner */}
            {approvals.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/90 px-4 py-2 text-[13px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                <span className="flex min-w-0 items-center gap-2">
                  <ShieldAlert className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span className="truncate font-medium">
                    有 {approvals.length} 项高危操作等待人工审批，确认前不会执行。
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => selectNav('overview', 'approvals')}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1 text-[13px] font-medium text-amber-900 transition-colors hover:bg-amber-500/25 dark:text-amber-100 cursor-pointer"
                >
                  去审批
                  <ChevronRight className="size-3.5" />
                </button>
              </div>
            )}

            {!extShell && <StudioTabs items={workspaceTabs(activeRoute.nav)} route={activeRoute} select={selectSubTab} proactiveAvailable={proactiveAvailable} />}
            {extShell ? (
              <ExtensionPanel page={extShell} state={extFrameState} builtin={Boolean(activeBuiltinView)}
                reload={() => confirmDiscard(reloadActiveExtension)} manage={() => selectNav('extensions', 'installed')}>
                  {activeBuiltinView && activeExtPlugin && (
                    <React.Suspense fallback={<ViewLoading />}>
                      <BuiltinExtensionView
                        key={`${activeExtPlugin}:${extReloadSeq}`}
                        viewKey={activeBuiltinView}
                        pluginName={activeExtPlugin}
                        routeOwners={status.routeOwners}
                      />
                    </React.Suspense>
                  )}

                  {!activeBuiltinView && activeExtUrl && activeExtPlugin && (
                    <iframe
                      ref={extFrameRef}
                      src={activeExtUrl}
                      title={extShell.title}
                      sandbox="allow-scripts allow-forms allow-downloads"
                      className="h-full w-full border-0 bg-[var(--coss-surface)]"
                    />
                  )}

              </ExtensionPanel>
            ) : (
              <main
                ref={mainRef}
                key={activeRoute.nav === 'cognitive' || activeRoute.nav === 'config' ? activeRoute.nav : `${activeRoute.nav}:${activeRoute.subTab}`}
                data-view={activeRoute.nav}
                className={cn(
                  'kenshio-view-enter flex-1 overflow-y-auto',
                  activeRoute.nav === 'chat'
                    ? 'p-3 sm:p-4'
                    : activeRoute.nav === 'cognitive' && activeRoute.subTab === 'space'
                      ? 'px-3 py-3 sm:px-5 sm:py-4'
                      : 'px-4 py-5 sm:px-6 lg:px-8',
                )}
              >
                <ViewErrorBoundary
                  resetKey={`${activeRoute.nav}:${activeRoute.subTab}:${activeRoute.memoryTool ?? ''}`}
                  onBackToOverview={() => selectNav('overview')}
                >
                  <React.Suspense fallback={<ViewLoading />}>
                    <WorkspaceRouteContent render={renderWorkspaceRoute} />
                  </React.Suspense>
                </ViewErrorBoundary>
              </main>
            )}
          </div>
          </StudioUpdates>
        </div>
      )}

      {/* Global Confirmation Modal (replaces bare window.confirm) */}
      <Modal
        open={Boolean(confirmModal)}
        onOpenChange={(open) => {
          if (!open && !confirmBusy) setConfirmModal(null);
        }}
        preventClose={confirmBusy}
        size="sm"
        title={confirmModal?.title}
        description={confirmModal?.description}
        footer={
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={confirmBusy}
              onClick={() => setConfirmModal(null)}
            >
              取消
            </Button>
            <Button
              variant={confirmModal?.danger ? 'destructive' : 'brand'}
              size="sm"
              loading={confirmBusy}
              onClick={async () => {
                if (!confirmModal) return;
                setConfirmBusy(true);
                try {
                  await confirmModal.onConfirm();
                } finally {
                  setConfirmBusy(false);
                  setConfirmModal(null);
                }
              }}
            >
              {confirmModal?.confirmText ?? '确认'}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-slate-600 dark:text-slate-300">
          确认后立即生效，请核对是否继续。
        </p>
      </Modal>
    </div>
  );
}
