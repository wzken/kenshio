export type ActionCardAction =
  | { label: string; kind: 'prompt'; prompt: string }
  | { label: string; kind: 'navigate'; route: string }
  | { label: string; kind: 'approval'; requestId: string; allow: boolean };

export interface ActionCardData {
  title: string;
  description?: string;
  actions: ActionCardAction[];
}

const APPROVAL_REQUEST_ID_RE = /^(?:apr|cfg)-[a-f0-9]{6,16}$/;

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

export function normalizeStudioRoute(raw: unknown): string | undefined {
  const value = boundedText(raw, 80);
  if (!value) return undefined;
  const route = value.replace(/^#/, '');
  if (!route || /[\\?#%\s]/.test(route)) return undefined;
  const segments = route.split('/');
  if (segments.length > 2) return undefined;
  const nav = segments[0] ?? '';
  const subTab = segments[1];
  if (!Object.hasOwn(STUDIO_ROUTES, nav)) return undefined;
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
  if (value.kind === 'approval') {
    const requestId = boundedText(value.requestId, 32);
    if (!requestId || !APPROVAL_REQUEST_ID_RE.test(requestId)) return undefined;
    if (typeof value.allow !== 'boolean') return undefined;
    return { label, kind: 'approval', requestId, allow: value.allow };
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
