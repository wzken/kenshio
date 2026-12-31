import type { ActionCard, ActionCardAction } from '../contracts.ts';

/**
 * WebChat `action-card` fenced block 的服务端闸门。
 *
 * 支持发送文本、跳转白名单 Studio 路由以及通过鉴权接口裁决审批。
 * 卡片解析失败或包含未知动作/路由时，整块降级为普通 `json`
 * 代码块，前端不会得到可点击按钮，因此点击前不存在任何副作用。
 */

const MAX_FENCE_CHARS = 8000;
const MAX_ACTIONS = 8;

/** 与 `web/src/navigation.ts` 对齐的 Studio 路由白名单（仅一级导航 + 已存在二级 Tab）。 */
const STUDIO_ROUTES: Readonly<Record<string, readonly string[]>> = {
  overview: ['dashboard', 'approvals'],
  chat: ['webchat'],
  bots: ['platforms'],
  config: ['ai', 'access', 'system'],
  models: ['providers', 'routing', 'embedding', 'catalog'],
  cognitive: ['memory', 'personas', 'space', 'wm', 'flow', 'media'],
  extensions: ['installed', 'skills', 'mcp', 'commands'],
  observability: ['stats', 'conversations', 'logs', 'trace'],
  system: ['general', 'security', 'maintenance'],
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

/** 归一化并校验 Studio 路由；只接受 `nav` 或 `nav/subTab`，拒绝外链/查询串/协议。 */
export function normalizeActionCardRoute(raw: unknown): string | undefined {
  const value = boundedText(raw, 80);
  if (!value) return undefined;
  const route = value.replace(/^#/, '');
  if (!route || /[\\?#%\s]/.test(route)) return undefined;
  const segments = route.split('/');
  if (segments.length > 2) return undefined;
  const nav = segments[0] ?? '';
  const subTab = segments[1];
  if (!Object.hasOwn(STUDIO_ROUTES, nav)) return undefined;
  const allowedSubTabs = STUDIO_ROUTES[nav];
  if (!allowedSubTabs) return undefined;
  if (subTab !== undefined && !allowedSubTabs.includes(subTab)) return undefined;
  return subTab ? `${nav}/${subTab}` : nav;
}

function parseAction(value: unknown): ActionCardAction | undefined {
  if (!isRecord(value)) return undefined;
  const label = boundedText(value.label, 40);
  if (!label) return undefined;
  if (value.kind === 'prompt') {
    const prompt = boundedText(value.prompt, 4000);
    if (!prompt) return undefined;
    return { label, kind: 'prompt', prompt };
  }
  if (value.kind === 'navigate') {
    const route = normalizeActionCardRoute(value.route);
    if (!route) return undefined;
    return { label, kind: 'navigate', route };
  }
  if (value.kind === 'approval' && typeof value.requestId === 'string'
    && /^(?:apr|cfg)-[a-f0-9]{6,16}$/.test(value.requestId)
    && typeof value.allow === 'boolean') {
    return { label, kind: 'approval', requestId: value.requestId, allow: value.allow };
  }
  return undefined;
}

/** 严格解析动作卡片；任一字段非法都返回 undefined，调用方必须整块降级。 */
export function parseActionCard(value: unknown): ActionCard | undefined {
  if (!isRecord(value)) return undefined;
  const title = boundedText(value.title, 80);
  if (!title) return undefined;
  const descriptionRaw = value.description;
  const description = descriptionRaw === undefined ? undefined : boundedText(descriptionRaw, 400);
  if (descriptionRaw !== undefined && description === undefined) return undefined;
  if (!Array.isArray(value.actions)) return undefined;
  if (value.actions.length === 0 || value.actions.length > MAX_ACTIONS) return undefined;
  const actions = value.actions.map(parseAction);
  if (actions.length === 0 || actions.some((action) => action === undefined)) return undefined;
  return {
    title,
    ...(description ? { description } : {}),
    actions: actions as ActionCardAction[],
  };
}

function downgradeFence(body: string): string {
  return '```json\n' + body.trim() + '\n```';
}

/**
 * 扫描完整 fenced block：合法 `action-card` 原样保留；非法 JSON/动作/路由降级为
 * 普通 `json` 代码块。流式增量阶段由前端保持只读，最终消息以本函数结果为准。
 */
export function sanitizeActionCards(text: string): string {
  return text.replace(
    /^```action-card[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm,
    (match, body: string) => {
      if (body.length > MAX_FENCE_CHARS) return downgradeFence(body);
      try {
        return parseActionCard(JSON.parse(body) as unknown) ? match : downgradeFence(body);
      } catch {
        return downgradeFence(body);
      }
    },
  );
}
