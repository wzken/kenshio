import * as React from 'react';
import { Button, SchemaForm } from '../components/ui/coss';
import type { ModelsPayload, PluginConfigSchema } from '../types';

export interface ConfigVisualEditorProps {
  fileName: 'system.json';
  data: Record<string, unknown>;
  onChange: (nextData: Record<string, unknown>) => void;
}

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

export function ConfigVisualEditor({ data, onChange }: ConfigVisualEditorProps): React.JSX.Element {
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
    <div className="space-y-3">
      <SchemaForm schema={SYSTEM_SCHEMA} value={value} onChange={update} modelsData={EMPTY_MODELS} columns={2} />
      {Boolean(value.httpProxy) && (
        <Button type="button" variant="ghost" size="sm" onClick={() => update({ ...value, httpProxy: '' })}>清除代理</Button>
      )}
    </div>
  );
}
