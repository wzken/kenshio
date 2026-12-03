import * as React from 'react';
import { ArrowUpRight, Sparkles } from 'lucide-react';

export type ActionCardAction =
  | { label: string; kind: 'prompt'; prompt: string }
  | { label: string; kind: 'navigate'; route: string };

export interface ActionCardData {
  title: string;
  description?: string;
  actions: ActionCardAction[];
}

const STUDIO_ROUTES: Readonly<Record<string, readonly string[]>> = {
  overview: ['dashboard', 'approvals'],
  chat: ['webchat'],
  config: ['ai', 'platforms', 'access', 'sessions', 'raw-json'],
  models: ['providers', 'routing', 'embedding', 'catalog'],
  cognitive: ['space', 'wm', 'flow', 'media'],
  extensions: ['installed', 'skills', 'mcp', 'commands', 'mcp-skills'],
  observability: ['stats', 'logs', 'trace'],
  system: ['general', 'security', 'maintenance', 'storage'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > maxChars) return undefined;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return undefined;
  return text;
}

export function normalizeStudioRoute(raw: unknown): string | undefined {
  const value = boundedText(raw, 80);
  if (!value) return undefined;
  const route = value.replace(/^#/, '').replace(/^\/+/, '');
  if (!route || /[\\?#%\s]/.test(route)) return undefined;
  const segments = route.split('/');
  if (segments.length > 2) return undefined;
  const nav = segments[0] ?? '';
  const subTab = segments[1];
  const allowed = STUDIO_ROUTES[nav];
  if (!allowed) return undefined;
  if (subTab !== undefined && !allowed.includes(subTab)) return undefined;
  return subTab ? `${nav}/${subTab}` : nav;
}

function parseAction(value: unknown): ActionCardAction | undefined {
  if (!isRecord(value)) return undefined;
  const label = boundedText(value.label, 40);
  if (!label) return undefined;
  if (value.kind === 'prompt') {
    const prompt = boundedText(value.prompt, 4000);
    return prompt ? { label, kind: 'prompt', prompt } : undefined;
  }
  if (value.kind === 'navigate') {
    const route = normalizeStudioRoute(value.route);
    return route ? { label, kind: 'navigate', route } : undefined;
  }
  return undefined;
}

/** 严格解析；任何字段非法都返回 undefined，由调用方降级成普通代码块。 */
export function parseActionCard(raw: string): ActionCardData | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const title = boundedText(value.title, 80);
  if (!title) return undefined;
  const descriptionRaw = value.description;
  const description = descriptionRaw === undefined ? undefined : boundedText(descriptionRaw, 400);
  if (descriptionRaw !== undefined && description === undefined) return undefined;
  if (!Array.isArray(value.actions) || value.actions.length === 0 || value.actions.length > 8) {
    return undefined;
  }
  const actions: ActionCardAction[] = [];
  for (const item of value.actions) {
    const action = parseAction(item);
    if (!action) return undefined;
    actions.push(action);
  }
  return { title, ...(description ? { description } : {}), actions };
}

export interface ActionCardBlockProps {
  raw: string;
  onPrompt?: (prompt: string) => void;
  onNavigate?: (route: string) => void;
  disabled?: boolean;
}

/**
 * 零副作用动作卡片：渲染阶段只解析 JSON，不调用任何 API。
 * 只有用户点击按钮后才发送 prompt 或导航到白名单 Studio 路由。
 */
export function ActionCardBlock({ raw, onPrompt, onNavigate, disabled }: ActionCardBlockProps) {
  const card = React.useMemo(() => parseActionCard(raw), [raw]);
  if (!card) return null;

  return (
    <div className="my-2 overflow-hidden rounded-2xl border border-teal-200/80 bg-gradient-to-br from-teal-50/80 to-white p-3.5 dark:border-teal-900/60 dark:from-teal-950/35 dark:to-[#14161a]">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-teal-600/10 text-teal-700 dark:bg-teal-400/10 dark:text-teal-300">
          <Sparkles className="size-3.5" />
        </span>
        <div className="min-w-0">
          <p className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">{card.title}</p>
          {card.description && (
            <p className="mt-0.5 text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {card.description}
            </p>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {card.actions.map((action, index) => (
          <button
            key={`${action.kind}-${action.label}-${index}`}
            type="button"
            disabled={disabled || !(action.kind === 'prompt' ? onPrompt : onNavigate)}
            onClick={() => {
              if (action.kind === 'prompt') onPrompt?.(action.prompt);
              else onNavigate?.(action.route);
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-teal-600/20 bg-white px-3 py-1.5 text-[12.5px] font-medium text-teal-800 shadow-2xs transition-colors hover:border-teal-500/40 hover:bg-teal-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-teal-400/20 dark:bg-[#181b21] dark:text-teal-200 dark:hover:bg-teal-950/40"
          >
            {action.label}
            {action.kind === 'navigate' && <ArrowUpRight className="size-3" />}
          </button>
        ))}
      </div>
    </div>
  );
}
