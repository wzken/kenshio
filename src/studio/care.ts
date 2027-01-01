import type { ScopeKey } from '../contracts.ts';
import { careInspectors } from '../engine/proactive/care.ts';
import { readCare, saveCare, validCarePolicy } from '../ledger/care.ts';
import { connectionScope } from '../ledger/connection.ts';
import { error } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

export function care(options: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  const { db, cognitive } = options;
  const inspect = careInspectors.get(db);
  if (!cognitive || !inspect) return error(503, '主动服务不可用');
  if (request.method !== 'GET' && request.method !== 'POST') return error(405, '不支持的操作');
  const read = request.method === 'GET';
  const input: Record<string, unknown> = (read ? request.query : request.body) ?? {};
  if ((!read && Object.keys(request.query ?? {}).length) || connectionScope(input.scopeKey)?.chatType !== 'private') return error(400, '主动陪伴仅支持明确的私聊会话');
  const scopeKey = input.scopeKey as ScopeKey;
  const now = Date.now();
  const headers = { 'Cache-Control': 'no-store' };
  const keys = (...allowed: string[]) => Object.keys(input).every(k => k === 'scopeKey' || allowed.includes(k));
  const invalid = () => error(400, '请核对时段、频率和操作对象');
  try {
    if (read) {
      if (!keys()) return invalid();
      return { status: 200, headers, body: db.transaction(() => inspect(scopeKey, now))() };
    }
    const { action, policy, at, revision } = input;
    if (action === 'preview') {
      if (!keys('action', 'policy', 'at') || !validCarePolicy(policy) || (at !== undefined && (typeof at !== 'number'
        || !Number.isSafeInteger(at) || at < now - 60_000 || at > now + 7 * 86_400_000))) return invalid();
      return { status: 200, headers, body: db.transaction(() => inspect(scopeKey, at ?? now, policy))() };
    }
    if (cognitive.longTermMode !== 'full') return error(403, '仅在读写与学习模式下允许修改陪伴策略');
    if (!Number.isSafeInteger(revision) || typeof revision !== 'number' || revision < 0 || input.confirm !== true) return invalid();
    const next = action === 'release' && keys('action', 'revision', 'confirm') ? null
      : action === 'save' && keys('action', 'revision', 'confirm', 'policy') && validCarePolicy(policy) ? policy : undefined;
    if (next === undefined) return invalid();
    return db.transaction(() => {
      const current = readCare(db, scopeKey);
      if (current.revision !== revision) return error(409, '设置已变化，请刷新再确认');
      if (!current.managed && (!next || !next.enabled)) return invalid();
      if (next?.enabled && inspect(scopeKey, now, next).reason === 'invalid_timezone') {
        return error(400, '主动策略时区无效，请先核对时区再开启陪伴');
      }
      if (!saveCare(db, scopeKey, revision, next)) return error(409, '请核对当前配置');
      return { status: 200, headers, body: inspect(scopeKey, now) };
    }).immediate();
  } catch {
    return error(503, '无法核实当前陪伴策略或来源，已停止操作，请检查本地记录');
  }
}
