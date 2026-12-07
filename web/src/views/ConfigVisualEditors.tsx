import * as React from 'react';
import { AlertTriangle, Plus, Trash2, Users } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  SchemaForm,
  Select,
} from '../components/ui/coss';
import {
  type AdminEntry,
  type ModelsPayload,
  type PluginConfigSchema,
  type PluginItem,
} from '../types';
import { BootStateVisualViewer } from './config-visual/BootStateViewer';
import { PluginConfigsEditor } from './config-visual/PluginConfigsEditor';

export interface ConfigVisualEditorProps {
  fileName: string;
  data: unknown;
  readonly: boolean;
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  onChange: (nextData: unknown) => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}

const KNOWN_PLATFORMS = ['onebot', 'webchat'] as const;
const EMPTY_MODELS: ModelsPayload = {
  endpoints: { endpoints: [], roles: {} },
  catalog: {},
  overrides: {},
};

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function numeric(value: unknown, fallback: number, min = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(min, parsed) : fallback;
}

/* system.json */
const SYSTEM_SCHEMA: PluginConfigSchema = {
  title: '系统设置',
  fields: {
    timezone: {
      type: 'string',
      label: '时间感知时区',
      default: 'Asia/Shanghai',
      help: 'IANA 时区，例如 Asia/Shanghai、Asia/Tokyo、Europe/London 或 UTC',
    },
    cacheMaxMb: {
      type: 'number',
      label: '缓存上限（MB）',
      default: 512,
      slider: { min: 16, max: 4096, step: 16 },
      help: '缓存文件超过上限后自动回收旧文件。',
    },
    hfMirror: {
      type: 'string',
      label: 'HuggingFace 镜像',
      help: '例如 https://hf-mirror.com；留空使用官方地址。',
    },
    httpProxy: {
      type: 'string',
      label: 'HTTP 代理',
      secret: true,
      help: '仅支持 http:// 或 https://（不支持 SOCKS）；模型请求与联网搜索共用，留空直连。',
    },
    noProxy: {
      type: 'string[]',
      label: '不走代理的地址',
      help: '支持 localhost、域名、IP 与 10.* / 192.168.* 等通配。',
    },
    trustProxyHeaders: {
      type: 'boolean',
      label: '信任反向代理头 X-Forwarded-For',
      help: '仅在通过 Nginx、Caddy 或 Cloudflare 等可信反代暴露控制台时开启。',
      advanced: true,
    },
    maxAttempts: {
      type: 'number',
      label: '最大登录失败次数',
      default: 5,
      help: '单 IP 在时间窗口内达到此次数即触发拦截。',
      advanced: true,
    },
    windowMinutes: {
      type: 'number',
      label: '限流时间窗口（分钟）',
      default: 15,
      help: '登录失败计数在窗口结束后自动清零。',
      advanced: true,
    },
  },
};

function SystemConfigVisualEditor({
  data,
  onChange,
}: {
  data: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}): React.JSX.Element {
  const rateLimit = isPlainObj(data.authRateLimit) ? data.authRateLimit : {};
  const windowMs = numeric(rateLimit.windowMs, 15 * 60_000, 1000);
  const value: Record<string, unknown> = {
    timezone: typeof data.timezone === 'string' && data.timezone ? data.timezone : 'Asia/Shanghai',
    cacheMaxMb: numeric(data.cacheMaxMb, 512, 16),
    hfMirror: typeof data.hfMirror === 'string' ? data.hfMirror : '',
    httpProxy: typeof data.httpProxy === 'string' ? data.httpProxy : '',
    noProxy: Array.isArray(data.noProxy)
      ? data.noProxy.filter((item): item is string => typeof item === 'string')
      : ['localhost', '127.0.0.1', '::1', '10.*', '192.168.*'],
    trustProxyHeaders: Boolean(data.trustProxyHeaders),
    maxAttempts: Math.floor(numeric(rateLimit.maxAttempts, 5, 1)),
    windowMinutes: Math.round((windowMs / 60_000) * 100) / 100,
  };
  const update = (next: Record<string, unknown>) => {
    const nextData: Record<string, unknown> = {
      ...data,
      timezone: String(next.timezone ?? '').trim() || 'Asia/Shanghai',
      cacheMaxMb: Math.round(numeric(next.cacheMaxMb, 512, 16)),
      hfMirror: String(next.hfMirror ?? ''),
      httpProxy: String(next.httpProxy ?? '').trim(),
      noProxy: Array.isArray(next.noProxy)
        ? next.noProxy.map((item) => String(item).trim()).filter(Boolean)
        : [],
      trustProxyHeaders: Boolean(next.trustProxyHeaders),
      authRateLimit: {
        ...rateLimit,
        maxAttempts: Math.floor(numeric(next.maxAttempts, 5, 1)),
        windowMs: Math.max(1000, Math.round(numeric(next.windowMinutes, 15, 0.1) * 60_000)),
      },
    };
    delete nextData.webuiPasswordHash;
    onChange(nextData);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2.5 text-[13px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
        <AlertTriangle className="size-4 shrink-0 text-amber-500" />
        <span>管理员密码摘要不会回显，也不能在这里覆写；修改密码请前往「系统设置」页。</span>
      </div>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">基础运行与登录防护</CardTitle>
          <CardDescription>时区、缓存回收、模型下载镜像与登录失败限流</CardDescription>
        </CardHeader>
        <CardContent>
          <SchemaForm schema={SYSTEM_SCHEMA} value={value} onChange={update} modelsData={EMPTY_MODELS} columns={2} />
          {Boolean(value.httpProxy) && (
            <Button type="button" variant="ghost" size="sm" onClick={() => update({ ...value, httpProxy: '' })}>清除代理</Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/* admins.json */
function AdminsConfigVisualEditor({
  data,
  onChange,
}: {
  data: AdminEntry[];
  onChange: (next: AdminEntry[]) => void;
}): React.JSX.Element {
  const list: AdminEntry[] = Array.isArray(data)
    ? data.map((item) => ({
        platform: typeof item?.platform === 'string' ? item.platform : 'onebot',
        uid: typeof item?.uid === 'string' ? item.uid : '',
      }))
    : [];
  const addRow = (platform = 'onebot', uid = '') => onChange([...list, { platform, uid }]);
  const updateRow = (index: number, patch: Partial<AdminEntry>) =>
    onChange(list.map((item, current) => (current === index ? { ...item, ...patch } : item)));
  const hasWebAdmin = list.some((item) => item.platform.trim() === 'webchat' && item.uid.trim() === 'web-admin');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
        <div className="flex items-center gap-2 text-[13px] text-zinc-600 dark:text-zinc-300">
          <Users className="size-3.5 text-zinc-400" />
          <span>已配置 <strong className="font-mono">{list.length}</strong> 位 Bot 管理员</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!hasWebAdmin && (
            <Button variant="ghost" size="xs" onClick={() => addRow('webchat', 'web-admin')}>
              <Plus className="size-3.5" /> 添网页测试台管理员
            </Button>
          )}
          <Button variant="outline" size="xs" onClick={() => addRow('onebot', '')}>
            <Plus className="size-3.5" /> 添加管理员
          </Button>
        </div>
      </div>
      {list.length === 0 ? (
        <EmptyState
          icon={<Users className="size-5" />}
          title="尚未配置 Bot 管理员"
          description="仅白名单内用户可执行高权限命令；群主与群管身份不会自动授权。"
        />
      ) : (
        <div className="space-y-2.5">
          {list.map((item, index) => {
            const known = KNOWN_PLATFORMS.includes(item.platform as (typeof KNOWN_PLATFORMS)[number]);
            return (
              <div
                key={index}
                className="flex flex-col gap-2 rounded-xl border border-zinc-200/80 bg-white p-3 sm:flex-row sm:items-center dark:border-zinc-800 dark:bg-zinc-900/70"
              >
                <Select
                  selectSize="sm"
                  wrapperClassName="sm:w-52"
                  value={known ? item.platform : '__custom__'}
                  onChange={(event) => {
                    const next = event.target.value;
                    updateRow(index, { platform: next === '__custom__' ? (known ? '' : item.platform) : next });
                  }}
                  options={[
                    { value: 'onebot', label: 'onebot（QQ）' },
                    { value: 'webchat', label: 'webchat（网页测试台）' },
                    { value: '__custom__', label: '自定义平台...' },
                  ]}
                />
                {!known && (
                  <Input
                    inputSize="sm"
                    value={item.platform}
                    onChange={(event) => updateRow(index, { platform: event.target.value })}
                    placeholder="自定义平台，如 telegram"
                    className="font-mono sm:w-40"
                  />
                )}
                <Input
                  inputSize="sm"
                  value={item.uid}
                  onChange={(event) => updateRow(index, { uid: event.target.value })}
                  placeholder={item.platform === 'webchat' ? '例如 web-admin' : '输入用户 UID / QQ 号'}
                  className="flex-1 font-mono"
                />
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onChange(list.filter((_, current) => current !== index))}
                  title="删除管理员"
                  className="size-8 shrink-0 text-zinc-400 hover:text-red-600"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* Dispatcher */
export function ConfigVisualEditor({
  fileName,
  data,
  plugins,
  modelsData,
  onChange,
  showToast,
}: ConfigVisualEditorProps): React.JSX.Element {
  if (fileName === 'system.json') {
    return <SystemConfigVisualEditor data={isPlainObj(data) ? data : {}} onChange={(next) => onChange(next)} />;
  }
  if (fileName === 'plugin-configs.json') {
    return (
      <PluginConfigsEditor
        data={isPlainObj(data) ? data : {}}
        plugins={plugins}
        modelsData={modelsData}
        onChange={(next) => onChange(next)}
        showToast={showToast}
      />
    );
  }
  if (fileName === 'admins.json') {
    return <AdminsConfigVisualEditor data={Array.isArray(data) ? (data as AdminEntry[]) : []} onChange={(next) => onChange(next)} />;
  }
  if (fileName === '.boot-state.json') {
    return <BootStateVisualViewer data={isPlainObj(data) ? data : {}} />;
  }
  return <EmptyState title="当前文件暂不支持可视化表单" description="请切换至右上角「JSON 源码」模式进行编辑。" />;
}
