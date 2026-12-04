import * as React from 'react';
import { AlertTriangle, Cpu, Plus, Trash2, Users } from 'lucide-react';
import {
  Badge,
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
  Switch,
} from '../components/ui/coss';
import { cn } from '../lib/utils';
import {
  TASK_ROLES,
  type AdminEntry,
  type EndpointConfig,
  type EndpointsFileConfig,
  type ModelsPayload,
  type ModelTaskRole,
  type PluginConfigSchema,
  type PluginItem,
  type RoleRouteConfig,
  type SchemaField,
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

const ROLE_LABELS: Record<ModelTaskRole, { title: string; desc: string }> = {
  chat: { title: '主力对话', desc: '群聊与私聊的主回复模型' },
  vision: { title: '视觉多模态', desc: '图片理解与按需识图升级' },
  asr: { title: '语音转写', desc: '语音消息自动转写为文字' },
  distill: { title: '记忆蒸馏', desc: '后台把对话整理成长期记忆与关系' },
  judge: { title: '结构化判断', desc: '低延迟单选、布尔与打分决策' },
  coding: { title: '代码自演进', desc: 'AI 编写与升级业务插件' },
  embed_text: { title: '文本向量', desc: '记忆与知识库检索' },
  embed_vision: { title: '视觉向量', desc: '图片语义检索' },
};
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
        </CardContent>
      </Card>
    </div>
  );
}

/* endpoints.json */
function buildRoleSchema(): PluginConfigSchema {
  const fields: Record<string, SchemaField> = {};
  for (const role of TASK_ROLES) {
    const meta = ROLE_LABELS[role];
    fields[`${role}.primary`] = {
      type: 'string',
      label: `${meta.title} · 主模型`,
      help: `${meta.desc}。填写 endpointId/modelId，留空表示不绑定。`,
    };
    fields[`${role}.fallback`] = {
      type: 'string',
      label: `${meta.title} · 备用模型`,
      help: '主模型不可用时回退到该模型，可留空。',
    };
  }
  return { title: '角色主备路由', fields };
}
const ROLE_SCHEMA = buildRoleSchema();

function EndpointsConfigVisualEditor({
  data,
  onChange,
}: {
  data: EndpointsFileConfig;
  onChange: (next: EndpointsFileConfig) => void;
}): React.JSX.Element {
  const endpoints: EndpointConfig[] = Array.isArray(data.endpoints) ? data.endpoints : [];
  const roles: NonNullable<EndpointsFileConfig['roles']> = isPlainObj(data.roles)
    ? (data.roles as NonNullable<EndpointsFileConfig['roles']>)
    : {};
  const flatRoles: Record<string, unknown> = {};
  for (const role of TASK_ROLES) {
    flatRoles[`${role}.primary`] = roles[role]?.primary ?? '';
    flatRoles[`${role}.fallback`] = roles[role]?.fallback ?? '';
  }
  const toggleEndpoint = (index: number, enabled: boolean) => {
    onChange({
      ...data,
      endpoints: endpoints.map((endpoint, current) => (current === index ? { ...endpoint, enabled } : endpoint)),
    });
  };
  const updateRoles = (next: Record<string, unknown>) => {
    const nextRoles: NonNullable<EndpointsFileConfig['roles']> = { ...roles };
    for (const role of TASK_ROLES) {
      const route: RoleRouteConfig = isPlainObj(roles[role]) ? { ...roles[role] } : {};
      const primary = String(next[`${role}.primary`] ?? '').trim();
      const fallback = String(next[`${role}.fallback`] ?? '').trim();
      if (primary) route.primary = primary;
      else delete route.primary;
      if (fallback) route.fallback = fallback;
      else delete route.fallback;
      if (route.primary || route.fallback || route.params) nextRoles[role] = route;
      else delete nextRoles[role];
    }
    onChange({ ...data, roles: nextRoles });
  };
  const textEmbed = data.embedProfiles?.text;
  const visionEmbed = data.embedProfiles?.vision;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 rounded-xl border border-blue-200/80 bg-blue-50/70 px-3.5 py-2.5 text-[13px] text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-300">
        <Cpu className="size-4 shrink-0 text-blue-500" />
        <span>这里快速启停端点并调整角色主备；新增服务商、自动探测和高级请求头请前往「模型提供商」。</span>
      </div>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-sm">
            已配置服务端点
            <Badge variant="secondary" size="xs" className="font-mono">{endpoints.length}</Badge>
          </CardTitle>
          <CardDescription>一键切换各 AI 提供商端点的启用状态</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {endpoints.length === 0 ? (
            <EmptyState
              icon={<Cpu className="size-5" />}
              title="尚未配置 AI 提供商端点"
              description="请前往「模型提供商」添加 OpenAI、Gemini、Anthropic 或 Ollama 等端点。"
              className="py-6"
            />
          ) : endpoints.map((endpoint, index) => {
            const enabled = endpoint.enabled !== false;
            return (
              <div
                key={`${endpoint.id || index}-${index}`}
                className={cn(
                  'flex flex-col gap-3 rounded-xl border px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between',
                  enabled
                    ? 'border-zinc-200/90 bg-white dark:border-zinc-800 dark:bg-zinc-900/70'
                    : 'border-zinc-200/60 bg-zinc-50/60 opacity-65 dark:border-zinc-800/60 dark:bg-zinc-950/40',
                )}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                      {endpoint.id || `endpoint-${index + 1}`}
                    </span>
                    <Badge variant="outline" size="xs" className="font-mono">{endpoint.protocol || 'openai'}</Badge>
                    <Badge variant={endpoint.apiKey ? 'success' : 'outline'} size="xs">
                      {endpoint.apiKey ? '已配置密钥' : '无密钥'}
                    </Badge>
                  </div>
                  <div className="truncate font-mono text-[12px] text-zinc-500 dark:text-zinc-400">
                    {endpoint.baseUrl || '（默认协议地址）'}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="text-[12px] text-zinc-500">{enabled ? '已启用' : '已停用'}</span>
                  <Switch size="sm" checked={enabled} onCheckedChange={(checked) => toggleEndpoint(index, checked)} aria-label={`启停端点 ${endpoint.id}`} />
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">8 角色主备路由</CardTitle>
          <CardDescription>格式为 endpointId/modelId；留空使用角色默认或内置能力</CardDescription>
        </CardHeader>
        <CardContent>
          <SchemaForm schema={ROLE_SCHEMA} value={flatRoles} onChange={updateRoles} modelsData={EMPTY_MODELS} columns={2} />
        </CardContent>
      </Card>
      <details className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3.5 py-3 text-[13px] dark:border-zinc-800 dark:bg-zinc-950/40">
        <summary className="cursor-pointer select-none font-medium text-zinc-700 dark:text-zinc-300">向量引擎摘要</summary>
        <div className="mt-2 flex flex-wrap gap-2 font-mono text-[12px]">
          <Badge variant="secondary" size="xs">文本 {textEmbed?.dim ?? 1024}d</Badge>
          <Badge variant="secondary" size="xs">冷表 {textEmbed?.coldType ?? 'int8'}</Badge>
          <Badge variant={visionEmbed ? 'info' : 'outline'} size="xs">
            视觉 {visionEmbed ? `${visionEmbed.dim}d` : '未启用'}
          </Badge>
        </div>
      </details>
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
  if (fileName === 'endpoints.json') {
    const config: EndpointsFileConfig = isPlainObj(data)
      ? {
          ...data,
          endpoints: Array.isArray(data.endpoints) ? (data.endpoints as EndpointConfig[]) : [],
          roles: isPlainObj(data.roles) ? (data.roles as NonNullable<EndpointsFileConfig['roles']>) : {},
          embedProfiles: isPlainObj(data.embedProfiles) ? (data.embedProfiles as EndpointsFileConfig['embedProfiles']) : undefined,
        }
      : { endpoints: [], roles: {} };
    return <EndpointsConfigVisualEditor data={config} onChange={(next) => onChange(next)} />;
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
