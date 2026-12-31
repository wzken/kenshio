import type { CognitiveLedger, Context, PersonaRecord, WebuiRequest } from '../contracts.ts';
import { isPersonaBindingKey, normalizePersonaPreferences } from '../ledger/personas.ts';
import type { DeletablePersonaStore } from '../ledger/personas.ts';
import type { StudioApiResponse, StudioRouteSpec } from './types.ts';

const PERSONA_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

interface ToolSource {
  id: string;
  label: string;
  kind: 'builtin' | 'plugin' | 'mcp' | 'skill';
  enabled: boolean;
  tools: Array<{ name: string; description: string; enabled: boolean }>;
}

export function personaToolSources(ctx: Context): ToolSource[] {
  const manager = ctx.get('pluginManager') as {
    listDetailed?: () => Array<{
      id: string;
      name: string;
      isCore?: boolean;
      enabled: boolean;
      status?: string;
      schema?: { title?: string };
    }>;
  } | undefined;
  const metadata = manager?.listDetailed?.() ?? [];
  const groups = new Map<string, ToolSource>();
  for (const tool of ctx.get('pipeline')?.listTools() ?? []) {
    const source = metadata.find((item) => item.id === tool.plugin || item.name === tool.plugin);
    const enabled = source?.enabled !== false && (source?.status === undefined || source.status === 'running');
    const kind = tool.plugin === 'ext-mcp-skills' && tool.name.startsWith('mcp_')
      ? 'mcp'
      : tool.plugin === 'ext-mcp-skills' && tool.name === 'load_skill'
        ? 'skill'
        : source?.isCore || tool.plugin === 'anonymous' || tool.plugin === 'kernel'
          ? 'builtin'
          : 'plugin';
    const id = kind === 'plugin' ? `plugin:${source?.id ?? tool.plugin}` : kind;
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        label: kind === 'builtin' ? '内置工具' : kind === 'mcp' ? 'MCP' : kind === 'skill' ? '技能' : source?.schema?.title ?? tool.plugin,
        kind,
        enabled,
        tools: [],
      };
      groups.set(id, group);
    }
    group.enabled ||= enabled;
    group.tools.push({ name: tool.name, description: tool.spec.description, enabled: enabled && tool.policy?.enabled !== false });
  }
  return [...groups.values()];
}

export const PERSONA_ROUTES = [
  { method: 'GET', path: '/api/cognitive/personas', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/personas', auth: 'session', csrf: 'same-origin' },
  { method: 'PUT', path: '/api/cognitive/personas', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/personas/:id/default', auth: 'session', csrf: 'same-origin' },
  { method: 'GET', path: '/api/cognitive/personas/:id/memories', auth: 'session', csrf: 'none' },
  { method: 'POST', path: '/api/cognitive/personas/:id/memories', auth: 'session', csrf: 'same-origin' },
  { method: 'DELETE', path: '/api/cognitive/personas/:id/memories/:atomId', auth: 'session', csrf: 'same-origin' },
  { method: 'DELETE', path: '/api/cognitive/personas/:id', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/personas/bind', auth: 'session', csrf: 'same-origin' },
  { method: 'POST', path: '/api/cognitive/personas/unbind', auth: 'session', csrf: 'same-origin' },
] as const satisfies readonly StudioRouteSpec[];

type PersonaRequest = Pick<WebuiRequest, 'body' | 'query' | 'params'>;

// Snapshot files belong to the optional extension, never to conversation-core.
const snapshotCleanup = new WeakMap<CognitiveLedger, (id: string) => void>();

export function handlePersonaRequest(
  cognitive: CognitiveLedger, route: StudioRouteSpec, req: PersonaRequest,
  tools?: () => ToolSource[],
): StudioApiResponse {
  const personaStore = cognitive.personas as DeletablePersonaStore;
  const mode = cognitive.longTermMode;
  const reject = (status: number, body: Record<string, unknown>): StudioApiResponse => ({ status, body });
  const fail = (status: number, error: string) => reject(status, { ok: false, error });
  const ok = (body: unknown): StudioApiResponse => ({ status: 200, body });
  if (!personaStore) return fail(503, '人格仓库未就绪。');
  if (mode !== 'off' && mode !== 'readonly' && mode !== 'full') return fail(503, '长期记忆模式不可用。');
  const savePersona = (): StudioApiResponse => {
    const body = req.body ?? {};
    if (typeof body.name !== 'string' || typeof body.body !== 'string' || (body.id !== undefined && typeof body.id !== 'string')) return fail(400, '人格字段格式非法。');
    const id = String(body.id ?? '').trim();
    const name = String(body.name ?? '').trim();
    const text = String(body.body ?? '');
    if (!name || name.length > 64) return fail(400, '人格名称不能为空且不超过 64 字。');
    if (!text.trim() || text.length > 200_000) return fail(400, '人格正文不能为空且不超过 200000 字。');
    if (id && (!PERSONA_ID_RE.test(id) || id === '.' || id === '..')) return fail(400, '人格 ID 只允许字母/数字/._-（1–64 字），不能是 . 或 ..。');
    const settings: Pick<Partial<PersonaRecord>, 'memoryMode' | 'toolMode' | 'selectedTools' | 'errorReply' | 'beginDialogs' | 'preferences'> = {};
    if (body.memoryMode !== undefined) {
      if (body.memoryMode !== 'shared' && body.memoryMode !== 'persona') {
        return fail(400, 'memoryMode 只允许 shared 或 persona。');
      }
      settings.memoryMode = body.memoryMode;
    }
    if (body.toolMode !== undefined) {
      if (body.toolMode !== 'all' && body.toolMode !== 'selected' && body.toolMode !== 'none') {
        return fail(400, 'toolMode 只允许 all、selected 或 none。');
      }
      settings.toolMode = body.toolMode;
    }
    if (body.selectedTools !== undefined) {
      if (!Array.isArray(body.selectedTools) || !body.selectedTools.every((tool: unknown) => typeof tool === 'string')) {
        return fail(400, 'selectedTools 必须是字符串数组。');
      }
      settings.selectedTools = [...new Set((body.selectedTools as string[]).map((tool) => tool.trim()).filter(Boolean))];
    }
    if (body.errorReply !== undefined) {
      if (typeof body.errorReply !== 'string') return fail(400, 'errorReply 必须是字符串。');
      settings.errorReply = body.errorReply.trim();
    }
    if (body.beginDialogs !== undefined) {
      if (!Array.isArray(body.beginDialogs)) return fail(400, 'beginDialogs 必须是消息数组。');
      settings.beginDialogs = [];
      for (const dialog of body.beginDialogs as unknown[]) {
        if (typeof dialog !== 'object' || dialog === null || !('role' in dialog) || !('content' in dialog)
          || (dialog.role !== 'user' && dialog.role !== 'assistant') || typeof dialog.content !== 'string' || !dialog.content.trim()) {
          return fail(400, 'beginDialogs 仅允许 user/assistant 角色及非空字符串 content。');
        }
        settings.beginDialogs.push({ role: dialog.role, content: dialog.content });
      }
    }
    try {
      if (body.preferences !== undefined) settings.preferences = normalizePersonaPreferences(body.preferences);
      const existing = id ? personaStore.get(id) : undefined;
      const expectedRaw = body.expectedRevision;
      if (expectedRaw !== undefined && typeof expectedRaw !== 'number' && typeof expectedRaw !== 'string') return fail(400, 'expectedRevision 必须是非负整数。');
      const expectedRevision = expectedRaw === undefined || expectedRaw === '' ? undefined : Number(expectedRaw);
      if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
        return fail(400, 'expectedRevision 必须是非负整数。');
      }
      if (!existing && expectedRevision) return fail(409, '人格已被删除，请刷新后重试。');
      if (existing && expectedRevision !== undefined && existing.revision !== expectedRevision) {
        return fail(409, `人格已被其他编辑更新（当前 revision=${existing.revision}），请刷新后重试。`);
      }
      const record = existing
        ? personaStore.update(existing.id, { name, body: text, ...settings }, { expectedRevision: expectedRevision ?? existing.revision })
        : personaStore.create({ id: id || `persona-${Date.now().toString(36)}`, name, body: text, ...settings });
      return ok({ ok: true, persona: record });
    } catch (error) {
      return fail(400, error instanceof TypeError || error instanceof RangeError ? error.message : '保存人格失败，请刷新后重试。');
    }
  };

  if (route.path.includes('/memories') && mode !== 'full' && !(mode === 'readonly' && route.method === 'GET')) {
    return fail(403, '当前模式不允许此自我记忆操作。');
  }
  switch (`${route.method} ${route.path}`) {
    case 'GET /api/cognitive/personas': {
      const scopeKey = req.query?.scopeKey;
      if (scopeKey !== undefined && !isPersonaBindingKey(scopeKey)) return fail(400, '会话键格式非法。');
      const bound = scopeKey ? personaStore.personaForSession(scopeKey) : undefined;
      const personas = personaStore.list();
      return ok({
        ok: true,
        personas,
        defaultPersonaId: personas.find((persona) => persona.isDefault)?.id ?? null,
        toolSources: tools?.() ?? [],
        longTermMode: mode,
        bindings: personaStore.listBindings(),
        ...(scopeKey ? { scopeKey, boundPersona: bound ? { id: bound.id, name: bound.name } : null } : {}),
      });
    }

    case 'POST /api/cognitive/personas': return savePersona();
    case 'PUT /api/cognitive/personas': {
      const id = req.body?.id;
      if (typeof id !== 'string' || !PERSONA_ID_RE.test(id)) {
        return fail(400, '人格 ID 格式非法。');
      }
      if (!personaStore.get(id)) return fail(404, '人格不存在。');
      return savePersona();
    }

    case 'POST /api/cognitive/personas/:id/default': {
      const id = req.params?.id;
      if (typeof id !== 'string' || !PERSONA_ID_RE.test(id)) return fail(400, '人格 ID 格式非法。');
      if (!personaStore.get(id)) return fail(404, '人格不存在。');
      const persona = personaStore.setDefault(id);
      return ok({ ok: true, defaultPersonaId: persona.id, persona });
    }

    case 'GET /api/cognitive/personas/:id/memories': {
      const id = req.params?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        return fail(400, '人格自我记忆 ID 只允许字母、数字、_ 或 -（1–64 字）。');
      }
      if (!personaStore.get(id)) return fail(404, '人格不存在。');
      return ok({ ok: true, memories: personaStore.listSelfMemories(id) });
    }

    case 'POST /api/cognitive/personas/:id/memories': {
      const id = req.params?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        return fail(400, '人格自我记忆 ID 只允许字母、数字、_ 或 -（1–64 字）。');
      }
      if (!personaStore.get(id)) return fail(404, '人格不存在。');
      const { content, subjectKey } = req.body ?? {};
      if (typeof content !== 'string' || !content.trim() || [...content.trim()].length > 500
        || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(content)) {
        return fail(400, 'content 必须是非空字符串，不超过 500 字且不含控制字符。');
      }
      if (subjectKey !== undefined && (typeof subjectKey !== 'string' || !subjectKey.trim()
        || [...subjectKey.trim()].length > 128 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(subjectKey))) {
        return fail(400, 'subjectKey 必须是非空字符串，不超过 128 字且不含控制字符。');
      }
      try {
        const memory = personaStore.addSelfMemory(id, {
          content: content.trim(),
          ...(typeof subjectKey === 'string' ? { subjectKey: subjectKey.trim() } : {}),
        });
        return ok({ ok: true, memory });
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return fail(400, error.message);
        throw error;
      }
    }

    case 'DELETE /api/cognitive/personas/:id/memories/:atomId': {
      const id = req.params?.id;
      const atomId = req.params?.atomId;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)
        || typeof atomId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(atomId)) {
        return fail(400, '人格或记忆 ID 格式非法。');
      }
      if (!personaStore.get(id)) return fail(404, '人格不存在。');
      if (!personaStore.deleteSelfMemory(id, atomId)) return fail(404, '自我记忆不存在。');
      return ok({ ok: true, id: atomId });
    }

    case 'DELETE /api/cognitive/personas/:id': {
      if (typeof personaStore.delete !== 'function') {
        return reject(503, { ok: false, error: '人格仓库未就绪，无法确认会话绑定，已拒绝删除。' });
      }
      const id = String(req.params?.id ?? '').trim();
      if (!id) return reject(400, { ok: false, code: 'invalid_id', error: '缺少人格 ID。', affectedSessions: 0 });
      const queryForce = req.query?.force;
      const bodyForce = req.body?.force;
      if ((queryForce !== undefined && queryForce !== '1') || (bodyForce !== undefined && typeof bodyForce !== 'boolean')) {
        return reject(400, { ok: false, error: 'force 查询参数仅支持 1，正文 force 必须是布尔值。' });
      }
      const result = personaStore.delete(id, { force: queryForce === '1' || bodyForce === true });
      if (!result.ok) return reject(result.code === 'memory_locked' ? 403 : result.code === 'not_found' ? 404 : result.code === 'invalid_id' ? 400 : 409, result);
      if (mode === 'full') snapshotCleanup.get(cognitive)?.(id);
      return ok({ ...result, message: `已删除人格，解绑 ${result.affectedSessions} 个会话并删除 ${result.deletedEvolutions} 条演化记录。` });
    }

    case 'POST /api/cognitive/personas/bind': {
      if (typeof req.body?.scopeKey !== 'string' || typeof req.body.personaId !== 'string') return fail(400, '会话或人格 ID 格式非法。');
      const scopeKey = req.body.scopeKey.trim();
      const personaId = String(req.body?.personaId ?? '').trim();
      if (!isPersonaBindingKey(scopeKey)) {
        return fail(400, 'scopeKey 格式非法，例如 qq:group:123。');
      }
      if (!personaStore.get(personaId)) return fail(400, `找不到人格 ${personaId}。`);
      try {
        personaStore.bindSession(scopeKey, personaId);
        return ok({ ok: true, scopeKey, personaId });
      } catch {
        return fail(500, '绑定人格失败，请稍后重试。');
      }
    }

    case 'POST /api/cognitive/personas/unbind': {
      const { scopeKey, personaId } = req.body ?? {};
      if (!isPersonaBindingKey(scopeKey)) {
        return fail(400, '会话键格式非法。');
      }
      if (typeof personaId !== 'string' || !PERSONA_ID_RE.test(personaId)) return fail(400, '人格 ID 格式非法。');
      if (!personaStore.unbindSession(scopeKey, personaId)) return fail(404, '会话绑定不存在或已变更。');
      return ok({ ok: true, scopeKey });
    }
    default: return fail(404, '人格接口不存在。');
  }
}

export function registerPersonaSnapshotCleanup(ctx: Context, onDeleted: (id: string) => void): void {
  const ledger = ctx.cognitive;
  snapshotCleanup.set(ledger, onDeleted);
  ctx.effect(() => () => {
    if (snapshotCleanup.get(ledger) === onDeleted) snapshotCleanup.delete(ledger);
  });
}
