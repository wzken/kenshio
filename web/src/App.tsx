import * as React from 'react';
import { Toaster } from 'sonner';
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  KeyRound,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Pin,
  PinOff,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
  XCircle,
} from 'lucide-react';
import { CommandPalette } from './components/CommandPalette';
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
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Modal,
  PasswordInput,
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
// 次级页面按需加载：首屏只保留概览/核心策略，避免一次性下载 ~700KB 单包
const ModelsView = React.lazy(() =>
  import('./views/ModelsView').then((m) => ({ default: m.ModelsView })),
);
const PluginsView = React.lazy(() =>
  import('./views/PluginsView').then((m) => ({ default: m.PluginsView })),
);
const ConfigsAndLogsView = React.lazy(() =>
  import('./views/ConfigsAndLogsView').then((m) => ({ default: m.ConfigsAndLogsView })),
);
const WebChatView = React.lazy(() =>
  import('./views/WebChatView').then((m) => ({ default: m.WebChatView })),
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
const BuiltinExtensionView = React.lazy(() =>
  import('./views/extensions/BuiltinExtensionView').then((m) => ({ default: m.BuiltinExtensionView })),
);
import { resolveBuiltinViewKey } from './views/extensions/view-keys';

import {
  cognitiveTabs,
  partitionSidebarExtensions,
  PRIMARY_NAV_ITEMS,
  resolveExtensionIcon,
  resolveRoute,
  SYSTEM_NAV_ITEM,
  WORKSPACE_SUB_TABS,
  type ExtPageDescriptor,
  type PrimaryNavId,
  type ResolvedRoute,
} from './navigation';
import type { ModelsTab } from './views/models/ModelsPage';

const DEFAULT_STATUS: StatusData = {
  version: '0.1.0',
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
  return <>{render()}</>;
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
const NAV_SCOPE_RE = /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/;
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

/** 从 URL hash 恢复路由：`#<nav>` / `#<nav>/<subTab>` / 旧 `#ext:<plugin>` 都由 resolveRoute 兜底。 */
function readInitialRoute(): ResolvedRoute {
  try {
    const raw = window.location.hash.replace(/^#/, '').trim();
    if (raw) {
      const [rawTab = '', rawSub] = raw.split('/');
      const resolved = resolveRoute(rawTab, rawSub);
      if (rawSub && WORKSPACE_SUB_TABS[resolved.nav].some((item) => item.id === rawSub)) {
        return { ...resolved, subTab: rawSub };
      }
      return resolved;
    }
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
  const [extExpanded, setExtExpanded] = React.useState(true);
  const [pinnedExt, setPinnedExt] = React.useState<string[]>(() => readPinnedExtensions());
  const [activeRoute, setActiveRoute] = React.useState<ResolvedRoute>(() => readInitialRoute());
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
    lens?: 'space' | 'flow' | 'wm';
    scopeKey?: string;
    atomId?: string;
    seq: number;
  } | null>(null);
  const [mediaTarget, setMediaTarget] = React.useState<{ scopeKey?: string; seq: number } | null>(null);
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
  const loadStatus = React.useCallback(async () => {
    const data = await api<StatusData>('GET', '/api/status');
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
    setPluginsLoading(false);
    setPluginsError(null);
    closeAllExtSse();
    disconnectLogStream();
  }, [closeAllExtSse, disconnectLogStream]);

  const {
    authChecked,
    authenticated,
    authDisabled,
    loginPassword,
    setLoginPassword,
    loginTotp,
    setLoginTotp,
    loginError,
    loggingIn,
    submitLogin,
    logout,
  } = useAuthSession({ onAuthenticated: bootstrap, onSessionEnded: handleSessionEnded });

  const {
    approvals,
    approvalsError,
    approvalsLoading,
    decidingApprovalId,
    loadApprovals,
    decideApproval,
  } = useApprovalsPolling({ authenticated, showToast });

  const extOpenSeqRef = React.useRef(0);
  // --- Navigation & Extensions（7+1 导航：一级工作台 + 二级 Tab）---
  const selectNav = React.useCallback(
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
      setActiveRoute({ nav, subTab: nextSubTab });
      if (nav === 'overview' && nextSubTab === 'approvals') void loadApprovals();
      if ((nav === 'config' || nav === 'extensions') && plugins.length === 0 && !pluginsLoading) {
        void loadPlugins().catch(() => {});
      }
    },
    [clearExtReadyTimer, closeAllExtSse, loadApprovals, loadPlugins, plugins.length, pluginsLoading],
  );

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
            ...(lens ? { lens } : {}),
            ...(scopeKey ? { scopeKey } : {}),
            ...(atomId ? { atomId } : {}),
            seq,
          });
        } else {
          setMediaTarget({ ...(scopeKey ? { scopeKey } : {}), seq });
        }
        selectNav('cognitive', subTab);
        return;
      }

      const extPlugin = activeExtPluginRef.current;

      if (msg.type === 'scopes') {
        try {
          const data = await api<{ scopes: Array<{ scopeKey: string; atoms: number }> }>('GET', '/api/cognitive/scopes');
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

  const openExtension = React.useCallback(
    async (pg: ExtPageMeta) => {
      const route = resolveRoute(`ext:${pg.pluginName}`);
      if (!route.extPlugin) {
        selectNav(route.nav, route.subTab);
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
    [armExtReadyTimer, clearExtReadyTimer, closeAllExtSse, selectNav, showToast],
  );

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



  // URL hash 同步（replaceState：不额外产生 hashchange 事件/历史条目）。
  React.useEffect(() => {
    try {
      window.history.replaceState(null, '', `#${activeRoute.nav}/${activeRoute.subTab}`);
    } catch {
      /* 无 history 权限：导航仍可用 */
    }
  }, [activeRoute.nav, activeRoute.subTab]);

  // observability 记住上次停留的 Tab。
  React.useEffect(() => {
    if (activeRoute.nav !== 'observability') return;
    try {
      localStorage.setItem('kenshio:last-obs-tab', activeRoute.subTab);
    } catch {
      /* 隐私模式：忽略 */
    }
  }, [activeRoute.nav, activeRoute.subTab]);

  // 旧书签 `#ext:<plugin>`：登录后自动打开对应扩展页（页面尚未注册时等下一次 status 刷新）。
  React.useEffect(() => {
    if (!authenticated || !activeRoute.extPlugin || activeExtPlugin) return;
    const pg = status.pages.find((item) => item.pluginName === activeRoute.extPlugin);
    if (pg) void openExtension(pg);
  }, [authenticated, activeExtPlugin, activeRoute.extPlugin, status.pages, openExtension]);

  // 外部扩展区置顶列表持久化。
  const togglePinExtension = React.useCallback((pluginName: string) => {
    setPinnedExt((prev) => {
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

  const reloadPluginsAndStatus = React.useCallback(async () => {
    await Promise.allSettled([loadPlugins(), loadStatus()]);
  }, [loadPlugins, loadStatus]);

  const reloadSystemAndAdmins = React.useCallback(async () => {
    await Promise.allSettled([loadSystem(), loadAdmins(), loadStatus()]);
  }, [loadSystem, loadAdmins, loadStatus]);

  const handleConfigSaved = React.useCallback(
    async (name: string) => {
      if (name === 'system.json') await loadSystem().catch(() => {});
      else if (name === 'plugin-configs.json') await reloadPluginsAndStatus();
      // 配置中心改单个插件参数（plugin:<id>）后也必须刷新插件列表：
      // 否则插件弹窗若用保存前拿到的旧 config 整份提交，会把刚保存的新值覆盖回去。
      else if (name.startsWith('plugin:')) await reloadPluginsAndStatus();
      else if (name === 'admins.json') await loadAdmins().catch(() => {});
    },
    [loadSystem, reloadPluginsAndStatus, loadAdmins],
  );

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
  const isCompactRail = isDesktop && activeRoute.nav === 'chat';
  // 进入聊天沉浸模式前的页面：点「返回导航」恢复，而不是永远回总览。
  const lastNonChatRouteRef = React.useRef<ResolvedRoute>({ nav: 'overview', subTab: 'dashboard' });
  React.useEffect(() => {
    if (activeRoute.nav !== 'chat') lastNonChatRouteRef.current = activeRoute;
  }, [activeRoute]);
  const returnFromChat = React.useCallback(() => {
    setActiveRoute(lastNonChatRouteRef.current);
  }, []);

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

  // 外部扩展页导航项：图标/标题全部来自插件元数据（resolveExtensionIcon），支持本地置顶。
  const renderExtNavItem = (pg: ExtPageDescriptor, compact: boolean) => {
    const Icon = resolveExtensionIcon(pg);
    const active = activeExtPlugin === pg.pluginName;
    const isPinned = pinnedExt.includes(pg.pluginName);
    const open = () => {
      const meta = status.pages.find((item) => item.pluginName === pg.pluginName);
      if (meta) void openExtension(meta);
    };
    return (
      <div
        key={pg.pluginName}
        className={cn(
          'group relative flex items-center rounded-[10px] text-[13px] transition-colors',
          compact ? 'justify-center py-2' : 'justify-between gap-1 px-2.5 py-1.5',
          active
            ? 'bg-black/[0.06] text-zinc-950 font-medium dark:bg-white/[0.09] dark:text-zinc-50'
            : 'text-zinc-600 hover:bg-black/[0.04] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-100',
        )}
      >
        <button
          type="button"
          onClick={open}
          title={pg.title}
          className={cn('flex min-w-0 items-center text-left cursor-pointer', compact ? 'justify-center' : 'flex-1 gap-2.5')}
        >
          <Icon className={cn('size-3.5 shrink-0', active ? 'text-[var(--coss-brand-fg)]' : 'opacity-75')} />
          {!compact && <span className="truncate">{pg.title}</span>}
        </button>
        {!compact && (
          <button
            type="button"
            onClick={() => togglePinExtension(pg.pluginName)}
            title={isPinned ? '取消置顶' : '置顶到侧边栏'}
            aria-label={isPinned ? `取消置顶 ${pg.title}` : `置顶 ${pg.title}`}
            className={cn(
              'shrink-0 rounded-md p-1 transition-opacity cursor-pointer hover:bg-black/[0.06] dark:hover:bg-white/[0.08]',
              isPinned ? 'opacity-75 hover:opacity-100' : 'opacity-0 group-hover:opacity-75 focus:opacity-100',
            )}
          >
            {isPinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
          </button>
        )}
      </div>
    );
  };

  // 工作区内容路由：一级 nav + 二级 subTab 决定渲染哪一页。
  const memoryAvailable = status.routeOwners.includes('memory-system');
  const proactiveAvailable = status.routeOwners.includes('proactive-runtime');
  const workspaceTabs = (nav: PrimaryNavId) => nav === 'cognitive' ? cognitiveTabs(status.routeOwners) : WORKSPACE_SUB_TABS[nav].filter((tab) => {
    if (nav === 'chat') return status.routeOwners.includes('ext-webchat');
    if (nav === 'observability' && tab.id !== 'logs') return status.routeOwners.includes('ext-observability');
    if (nav === 'system' && (tab.id === 'security' || tab.id === 'maintenance')) return status.routeOwners.includes('ext-maintenance');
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
    if (nav === 'config') {
      return (
        <ConfigCenterView
          subTab={subTab}
          plugins={plugins}
          routeOwners={status.routeOwners}
          pluginsLoading={pluginsLoading}
          pluginsError={pluginsError}
          modelsData={modelsData}
          logs={logs}
          onReloadPlugins={reloadPluginsAndStatus}
          onOpenExtByName={openExtensionByName}
          onNavigate={selectNav}
          onRestart={restartBot}
          onConfigSaved={handleConfigSaved}
          onClearLogs={clearLogs}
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
          modelsData={modelsData}
          onReload={reloadModelsAndStatus}
          showToast={showToast}
          tab={modelsTab}
        />
      );
    }
    if (nav === 'cognitive') {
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
          proactiveAvailable={proactiveAvailable}
          activeLens={lens}
          onLensChange={(next) => selectSubTab(next)}
          initialLens={cognitiveTarget?.lens}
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
          modelsData={modelsData}
          extPages={status.pages}
          onReload={reloadPluginsAndStatus}
          onOpenExt={openExtensionByName}
          showToast={showToast}
          subTab={subTab}
        />
      );
    }
    if (nav === 'observability') {
      if (subTab === 'logs') {
        return (
          <ConfigsAndLogsView
            mode="logs"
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
        systemSettings={systemSettings}
        admins={admins}
        status={status}
        onReload={reloadSystemAndAdmins}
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
    <div className="kenshio-shell-bg min-h-screen flex flex-col overflow-x-clip text-[var(--coss-text)]">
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
        position="bottom-right"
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
      {authChecked && authenticated && (
        <CommandPalette
          open={cmdkOpen}
          onOpenChange={setCmdkOpen}
          theme={theme}
          pages={status.pages}
          isWorkspaceRouteAvailable={(nav, subTab) => subTab ? workspaceTabs(nav).some((tab) => tab.id === subTab) : workspaceTabs(nav).length > 0}
          pendingApprovals={approvals.length}
          onNavigate={(nav, subTab) => selectNav(nav, subTab)}
          onOpenExt={(pg) => void openExtension(pg)}
          onToggleTheme={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
          onRestart={() => void restartBot()}
        />
      )}

      {/* Initial Loading Skeleton */}
      {!authChecked && (
        <div className="coss-dot-grid flex flex-1 items-center justify-center p-6">
          <div className="flex flex-col items-center gap-3">
            <div className="kenshio-brand-mark flex size-11 items-center justify-center rounded-2xl text-base font-bold text-white animate-pulse">
              汐
            </div>
            <div className="flex items-center gap-2 text-[13px] text-slate-500 dark:text-slate-400">
              正在连接 Kenshio 控制台…
            </div>
          </div>
        </div>
      )}

      {/* Login Screen */}
      {authChecked && !authenticated && (
        <div className="coss-dot-grid relative flex flex-1 flex-col items-center justify-center p-4">
          <div className="absolute top-4 right-4">
            <Button
              variant="outline"
              size="icon"
              onClick={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
              title={theme === 'dark' ? '切换浅色模式' : '切换深色模式'}
            >
              {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </Button>
          </div>

          <Card className="kenshio-floating-surface w-full max-w-[388px] border-[var(--coss-border-strong)] shadow-[var(--coss-shadow-md)]">
            <CardHeader className="items-center text-center pb-2 pt-8">
              <div className="kenshio-brand-mark mb-3.5 flex size-13 items-center justify-center rounded-2xl text-xl font-bold text-white">
                汐
              </div>
              <CardTitle className="text-lg tracking-tight">Kenshio · 栞汐控制台</CardTitle>
              <CardDescription className="mt-0.5">
                验证管理员身份，进入对话与认知工作台
              </CardDescription>
            </CardHeader>

            <CardContent className="pt-4 pb-7">
              <form onSubmit={submitLogin} className="space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="kenshio-login-password"
                    className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--coss-text)]"
                  >
                    <KeyRound className="size-3.5 text-[var(--coss-brand-fg)]" />
                    管理员密码
                  </label>
                  <PasswordInput
                    id="kenshio-login-password"
                    autoComplete="current-password"
                    autoFocus
                    required
                    placeholder="请输入控制台访问密码"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="kenshio-login-totp"
                    className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--coss-text)]"
                  >
                    <ShieldCheck className="size-3.5 text-[var(--coss-brand-fg)]" />
                    动态码或恢复码 <span className="text-[var(--coss-muted)] font-normal">（如已开启两步验证）</span>
                  </label>
                  <Input
                    id="kenshio-login-totp"
                    autoComplete="one-time-code"
                    maxLength={24}
                    placeholder="6 位动态码或恢复码，未开启可留空"
                    value={loginTotp}
                    onChange={(e) => setLoginTotp(e.target.value)}
                  />
                </div>

                {loginError && (
                  <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-[13px] text-rose-600 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
                    <XCircle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="leading-relaxed">{loginError}</span>
                  </div>
                )}

                <Button type="submit" variant="brand" size="md" loading={loggingIn} className="w-full">
                  {loggingIn ? '验证并进入工作台…' : '登录控制台'}
                </Button>
              </form>
            </CardContent>
          </Card>

          <p className="mt-5 max-w-sm text-center text-[12px] leading-relaxed text-slate-400 dark:text-slate-500">
            首次启动未设置密码时，随机初始密码会打印在服务端启动日志中；登录后可在「系统设置」修改。
          </p>
        </div>
      )}

      {/* Authenticated Console Shell */}
      {authChecked && authenticated && (
        <div className="flex flex-1 min-h-0">
          {/* Mobile Drawer Backdrop */}
          {drawerOpen && (
            <div
              onClick={() => setDrawerOpen(false)}
              className="kenshio-fade-in fixed inset-0 z-30 bg-slate-950/50 backdrop-blur-[2px] lg:hidden"
            />
          )}

          {/* Sidebar：桌面端吸顶定高，进入聊天页平滑收窄为极简图标细栏；移动端紧凑实底抽屉 */}
          <aside
            className={cn(
              'kenshio-sidebar-bg kenshio-drawer fixed inset-y-0 left-0 z-40 flex h-dvh flex-col border-r border-[var(--coss-border)] lg:sticky lg:top-0 lg:shrink-0 lg:translate-x-0',
              isCompactRail ? 'w-[228px] max-w-[74vw] lg:w-[68px]' : 'w-[228px] max-w-[74vw] lg:w-[252px]',
              drawerOpen ? 'translate-x-0' : '-translate-x-full',
            )}
          >
            {/* Brand Header */}
            <div
              className={cn(
                'flex h-12 shrink-0 items-center border-b border-[var(--coss-border)] lg:h-14',
                isCompactRail ? 'justify-center px-2' : 'justify-between px-3.5 lg:px-4',
              )}
            >
              <button
                type="button"
                onClick={() => selectNav('overview')}
                className="group flex min-w-0 items-center gap-2.5 text-left cursor-pointer"
                title="Kenshio 总览"
              >
                <span className="kenshio-brand-mark flex size-7 shrink-0 items-center justify-center rounded-[9px] text-[12.5px] font-semibold text-white lg:size-8 lg:rounded-[10px] lg:text-[13px]">
                  汐
                </span>
                <div className={cn('leading-tight', isCompactRail && 'lg:hidden')}>
                  <div className="text-[14.5px] font-semibold tracking-tight text-[var(--coss-text)] lg:text-[15px]">
                    Kenshio
                  </div>
                </div>
              </button>
              {!isCompactRail && (
                <div className="flex shrink-0 items-center gap-0.5 lg:hidden">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setDrawerOpen(false)}
                    title="关闭侧边栏"
                    aria-label="关闭侧边栏"
                    className="size-8 rounded-lg"
                  >
                    <X className="size-4" />
                  </Button>
                </div>
              )}
            </div>

            {/* Raycast 快捷命令入口（Cmd/Ctrl + K） */}
            <div className={cn('shrink-0 pt-3', isCompactRail ? 'flex flex-col items-center gap-1.5 px-2' : 'px-3')}>
              {isCompactRail ? (
                <>
                  <Button
                    variant="outline"
                    size="icon"
                    title="返回导航"
                    aria-label="返回导航"
                    data-action="back-to-navigation"
                    onClick={returnFromChat}
                    className="size-9 rounded-[10px]"
                  >
                    <ArrowLeft className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    title="全局命令面板 (⌘K)"
                    aria-label="打开命令面板"
                    onClick={() => setCmdkOpen(true)}
                    className="size-9 rounded-[10px]"
                  >
                    <Search className="size-4" />
                  </Button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setCmdkOpen(true)}
                  className="flex h-9 w-full cursor-pointer items-center gap-2 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-input-bg)] px-3 text-[13px] text-[var(--coss-muted)] shadow-[var(--coss-shadow-xs)] transition-colors hover:border-[var(--coss-brand-border)] hover:text-[var(--coss-text)]"
                >
                  <Search className="size-4 shrink-0 text-[var(--coss-brand-fg)] opacity-80" />
                  <span className="flex-1 truncate text-left">搜索功能或设置…</span>
                  <kbd className="hidden rounded-md border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[12px] font-medium text-[var(--coss-muted)] lg:inline-block">
                    ⌘K
                  </kbd>
                </button>
              )}
            </div>

            {/* Navigation */}
            <nav className={cn('flex-1 overflow-y-auto py-3.5 space-y-0.5', isCompactRail ? 'px-2' : 'px-2.5')}>
              {!isCompactRail && (
                <div className="px-3 pb-1.5 text-[12px] font-medium tracking-wide text-[var(--coss-muted)]">
                  工作台
                </div>
              )}
              {PRIMARY_NAV_ITEMS.filter((item) => workspaceTabs(item.id).length > 0).map((item) => {
                const Icon = item.icon;
                const active = activeRoute.nav === item.id && !extShell;
                const badge = item.badgeKey ? navBadges[item.badgeKey] : 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    onClick={() => selectNav(item.id)}
                    className={cn(
                      'relative flex w-full items-center rounded-[10px] text-[13px] font-medium transition-colors cursor-pointer lg:text-[13.5px]',
                      isCompactRail ? 'justify-center py-2.5 px-0' : 'gap-2.5 px-2.5 py-2 lg:gap-3 lg:px-3 lg:py-2.5',
                      active
                        ? 'bg-[var(--coss-brand-soft)] text-[var(--coss-text)] font-semibold before:absolute before:left-0 before:top-2 before:bottom-2 before:w-[3px] before:rounded-r-full before:bg-[var(--coss-brand)]'
                        : 'text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]',
                    )}
                  >
                    <Icon className={cn('size-[18px] shrink-0', active ? 'text-[var(--coss-brand-fg)]' : 'opacity-75')} />
                    {!isCompactRail && <span className="truncate">{item.label}</span>}
                    {badge > 0 &&
                      (isCompactRail ? (
                        <span className="absolute right-2 top-1.5 size-1.5 rounded-full bg-amber-500" />
                      ) : (
                        <span className="ml-auto rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-amber-700 dark:text-amber-300">
                          {badge}
                        </span>
                      ))}
                  </button>
                );
              })}

              {/* 已置顶的外部扩展页 */}
              {pinnedExtPages.length > 0 && (
                <div className={cn('pt-2.5 mt-2.5 border-t border-[var(--coss-border)]', isCompactRail && 'lg:border-t-0 lg:pt-1 lg:mt-1')}>
                  {!isCompactRail && (
                    <div className="px-3 pb-1.5 text-[12px] font-medium tracking-wide text-[var(--coss-muted)]">
                      已置顶
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {pinnedExtPages.map((pg) => renderExtNavItem(pg, isCompactRail))}
                  </div>
                </div>
              )}

              {/* Collapsible Extension Workspaces Group */}
              <div className={cn('pt-2.5 mt-2.5 border-t border-[var(--coss-border)]', isCompactRail && 'lg:pt-2 lg:mt-2')}>
                {isCompactRail ? (
                  <div className="space-y-0.5">
                    {collapsibleExtPages.map((pg) => renderExtNavItem(pg, true))}
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setExtExpanded((v) => !v)}
                      className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-[12px] font-medium tracking-wide text-[var(--coss-muted)] hover:text-[var(--coss-text)] transition-colors cursor-pointer"
                    >
                      <span>扩展工作台 ({collapsibleExtPages.length})</span>
                      <ChevronRight className={cn('size-4 transition-transform duration-150', extExpanded && 'rotate-90')} />
                    </button>

                    {extExpanded && (
                      <div className="mt-0.5 space-y-0.5">
                        {collapsibleExtPages.length === 0 ? (
                          <div className="px-3 py-2 text-[12px] text-[var(--coss-muted)]">暂无独立扩展页</div>
                        ) : (
                          collapsibleExtPages.map((pg) => renderExtNavItem(pg, false))
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </nav>

            {/* Fixed Sidebar Footer */}
            <div className={cn('shrink-0 border-t border-[var(--coss-border)]', isCompactRail ? 'p-2 space-y-1.5' : 'p-3 space-y-2')}>
              <button
                type="button"
                onClick={() => selectNav('system')}
                title={SYSTEM_NAV_ITEM.label}
                className={cn(
                  'relative flex w-full items-center rounded-[10px] text-[13.5px] font-medium transition-colors cursor-pointer',
                  isCompactRail ? 'justify-center py-2.5 px-0' : 'justify-between px-3 py-2.5',
                  activeRoute.nav === 'system' && !extShell
                    ? 'bg-[var(--coss-brand-soft)] text-[var(--coss-text)] font-semibold before:absolute before:left-0 before:top-2 before:bottom-2 before:w-[3px] before:rounded-r-full before:bg-[var(--coss-brand)]'
                    : 'text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]',
                )}
              >
                <span className="flex items-center gap-3">
                  <Settings className={cn('size-[18px]', activeRoute.nav === 'system' && !extShell && 'text-[var(--coss-brand-fg)]')} />
                  {!isCompactRail && <span>{SYSTEM_NAV_ITEM.label}</span>}
                </span>
              </button>

              <div
                className={cn(
                  'flex items-center text-[12px] text-[var(--coss-muted)]',
                  isCompactRail ? 'flex-col gap-1.5' : 'justify-between px-2.5 pt-0.5',
                )}
              >
                {!isCompactRail && (
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <span className={cn('size-1.5 rounded-full', status.safeMode ? 'bg-red-500' : 'bg-emerald-500')} />
                    <span>{status.safeMode ? '安全模式' : '在线运行'}</span>
                  </span>
                )}
                <div className={cn('flex items-center shrink-0', isCompactRail ? 'flex-col gap-1' : 'gap-1')}>
                  <button
                    type="button"
                    title={theme === 'dark' ? '切换浅色外观' : '切换深色外观'}
                    onClick={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-md hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)] transition-colors cursor-pointer',
                      isCompactRail ? 'p-1.5' : 'px-2 py-1.5',
                    )}
                  >
                    {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
                    {!isCompactRail && <span>{theme === 'dark' ? '浅色' : '深色'}</span>}
                  </button>
                  {!authDisabled && (
                    <button
                      type="button"
                      onClick={() => void logout()}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
                      title="退出登录"
                    >
                      <LogOut className="size-4" />
                      {!isCompactRail && '退出'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </aside>

          {/* Main Workspace Column */}
          <div className="flex flex-1 flex-col min-w-0 min-h-screen">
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

            {/* Mobile Top Header */}
            <header className="kenshio-sticky-bar sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between border-b border-[var(--coss-border)] px-3 lg:hidden">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setDrawerOpen(true)}
                aria-label="打开侧边栏"
              >
                <MenuIcon className="size-4" />
              </Button>
              <span className="truncate text-sm font-semibold">{currentTitle}</span>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setCmdkOpen(true)}
                  aria-label="打开命令面板"
                >
                  <Search className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => applyTheme(theme === 'dark' ? 'light' : 'dark')}
                  aria-label="切换主题"
                >
                  {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
                </Button>
              </div>
            </header>

            {/* Workspace Sub Tabs（chat 沉浸模式和独立扩展页不显示二级栏） */}
            {activeRoute.nav !== 'chat' && !extShell && workspaceTabs(activeRoute.nav).length > 1 && (
              <div className="kenshio-sticky-bar kenshio-no-scrollbar sticky top-12 z-20 shrink-0 overflow-x-auto border-b border-[var(--coss-border)] px-4 py-2 sm:px-6 lg:top-0 lg:px-8">
                <div className="flex items-center gap-1.5">
                  {workspaceTabs(activeRoute.nav).map((spec) => {
                    const active = activeRoute.subTab === spec.id || (!workspaceTabs(activeRoute.nav).some((tab) => tab.id === activeRoute.subTab) && workspaceTabs(activeRoute.nav)[0]?.id === spec.id);
                    return (
                      <button
                        key={spec.id}
                        type="button"
                        onClick={() => selectSubTab(spec.id)}
                        className={cn(
                          'relative inline-flex h-9 items-center whitespace-nowrap px-3 text-[13px] font-medium transition-colors cursor-pointer',
                          active
                            ? 'text-[var(--coss-text)] font-semibold'
                            : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                        )}
                      >
                        {spec.label}
                        {active && (
                          <span className="absolute inset-x-3 -bottom-2 h-[2px] rounded-full bg-[var(--coss-brand)]" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Active View Body：外部扩展页 = 受限 iframe；其余 = 7+1 工作台路由 */}
            {extShell ? (
              <main className="flex min-h-0 flex-1 flex-col">
                {/*
                  扩展页顶部工具条：占满 3.5rem，让下方 iframe 用明确的
                  `h-[calc(100dvh-3.5rem)]` 撑满视口——绝不依赖父级 `min-h-screen`
                  下的 `flex-1 + min-h-0`（父级高度不确定时 iframe 会塌成 0 高 = 纯白）。
                */}
                <div className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-black/[0.07] bg-white/75 px-4 backdrop-blur-md sm:px-6 dark:border-white/[0.08] dark:bg-[#0c0d10]/85">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-black/[0.07] bg-white text-[13px] dark:border-white/[0.09] dark:bg-white/[0.05]">
                      {extShell.icon || '🧩'}
                    </span>
                    <span className="truncate text-[13.5px] font-semibold text-zinc-900 dark:text-zinc-50">
                      {extShell.title}
                    </span>
                    <span className="hidden shrink-0 rounded-md border border-black/[0.08] px-1.5 py-0.5 font-mono text-[12px] text-zinc-500 sm:inline dark:border-white/[0.1] dark:text-zinc-400">
                      {extShell.pluginName}
                    </span>
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[12px] font-medium',
                          activeBuiltinView || extFrameState === 'ready'
                          ? 'border-emerald-200/80 bg-emerald-50/70 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/35 dark:text-emerald-300'
                          : extFrameState === 'timeout'
                            ? 'border-amber-200/80 bg-amber-50/70 text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-300'
                            : 'border-black/[0.08] bg-black/[0.03] text-zinc-500 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-400',
                      )}
                    >
                      <span
                        className={cn(
                          'size-1.5 rounded-full',
                          activeBuiltinView || extFrameState === 'ready'
                            ? 'bg-emerald-500'
                            : extFrameState === 'timeout'
                              ? 'bg-amber-500'
                              : 'animate-pulse bg-zinc-400',
                        )}
                      />
                      {activeBuiltinView
                        ? '内置视图'
                        : extFrameState === 'ready'
                          ? '已就绪'
                          : extFrameState === 'timeout'
                            ? '加载超时'
                            : '正在加载'}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="xs"
                      loading={!activeBuiltinView && extFrameState === 'loading'}
                      onClick={reloadActiveExtension}
                    >
                      <RefreshCw className="size-3.5" />
                      重新加载
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => selectNav('extensions', 'installed')}
                      title="返回插件与能力"
                    >
                      <ExternalLink className="size-3.5" />
                      插件管理
                    </Button>
                  </div>
                </div>

                <div className="relative min-h-0 flex-1 overflow-hidden">
                  {activeBuiltinView && activeExtPlugin && (
                    <React.Suspense fallback={<ViewLoading />}>
                      <BuiltinExtensionView
                        key={`${activeExtPlugin}:${extReloadSeq}`}
                        viewKey={activeBuiltinView}
                        pluginName={activeExtPlugin}
                      />
                    </React.Suspense>
                  )}

                  {!activeBuiltinView && activeExtUrl && activeExtPlugin && (
                    <iframe
                      ref={extFrameRef}
                      src={activeExtUrl}
                      title={extShell.title}
                      sandbox="allow-scripts allow-forms allow-downloads"
                      className="h-[calc(100dvh-3.5rem)] min-h-[420px] w-full border-0 bg-[#f5f5f7] dark:bg-[#0c0d10]"
                    />
                  )}

                  {!activeBuiltinView && extFrameState === 'loading' && (
                    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#f5f5f7]/92 dark:bg-[#0c0d10]/92">
                      <div className="flex items-center gap-2.5 rounded-xl border border-black/[0.07] bg-white/90 px-3.5 py-2.5 shadow-sm dark:border-white/[0.1] dark:bg-[#161920]/90">
                        <RefreshCw className="size-4 animate-spin text-zinc-400" />
                        <div className="space-y-0.5">
                          <p className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100">
                            正在载入「{extShell.title}」…
                          </p>
                          <p className="text-[12px] text-zinc-500 dark:text-zinc-400">
                            首次加载会签发一次性令牌并建立桥接，通常 1 秒内完成
                          </p>
                        </div>
                      </div>
                    </div>
                  )}

                  {!activeBuiltinView && extFrameState === 'timeout' && (
                    <div className="absolute inset-0 flex items-center justify-center bg-[#f5f5f7]/94 px-4 dark:bg-[#0c0d10]/94">
                      <div className="w-full max-w-md space-y-3 rounded-[16px] border border-amber-200/80 bg-white px-5 py-5 shadow-sm dark:border-amber-900/60 dark:bg-[#14161a]">
                        <div className="flex items-start gap-3">
                          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600 dark:bg-amber-950/50 dark:text-amber-300">
                            <ShieldAlert className="size-4.5" />
                          </span>
                          <div className="min-w-0 space-y-1">
                            <p className="text-[14px] font-semibold text-zinc-900 dark:text-zinc-50">
                              扩展页 5 秒内没有完成挂载
                            </p>
                            <p className="text-[12.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                              iframe 文档已返回，但页面脚本没有回传「就绪」。常见原因：插件被停用、
                              页面脚本报错，或扩展资源未随部署包发布。可先点「重新加载」；
                              仍失败请到「插件与能力」查看该插件的报错原因。
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button variant="brand" size="sm" onClick={reloadActiveExtension}>
                            <RefreshCw className="size-3.5" />
                            重新加载
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => selectNav('extensions', 'installed')}
                          >
                            去插件页排查
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </main>
            ) : (
              <main
                key={`${activeRoute.nav}:${activeRoute.subTab}`}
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
                  resetKey={`${activeRoute.nav}:${activeRoute.subTab}`}
                  onBackToOverview={() => selectNav('overview')}
                >
                  <React.Suspense fallback={<ViewLoading />}>
                    <WorkspaceRouteContent render={renderWorkspaceRoute} />
                  </React.Suspense>
                </ViewErrorBoundary>
              </main>
            )}
          </div>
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
