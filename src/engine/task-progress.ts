import type { Database } from 'better-sqlite3';
import type { Context } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { boundOrDefaultPersona } from './persona-resolve.ts';

interface TaskQuery {
  scopeKey: string;
  senderId: string;
  personaId: string;
  taskId: string;
  now: number;
}

const states = new Map([
  ['queued', '排队中'], ['running', '执行中'], ['completed', '已完成'], ['failed', '执行失败'],
  ['cancelled', '已取消'], ['interrupted', '执行中断'],
]);
const delivery = new Map([
  ['pending', '等待交付'], ['delivered', '已送达原会话'], ['unknown', '送达情况未知'],
  ['collect', '在原会话领取'], ['skipped', '未推送'], ['failed', '未送达'],
]);

type Reader = (input: Readonly<TaskQuery & { adapterId: string; accountId: string }>) =>
  { status: string; delivery?: string } | undefined;
const readers = new WeakMap<Database, { ctx: Context; read: Reader }>();

/** Deliberately not a broadcast of the owner identity or a general Jobs listing.
 * No callback can supply arbitrary text to another account. */
export function registerOwnedTaskReader(ctx: Context, read: Reader) {
  if (ctx.fiber.name !== 'ext-subagent') throw new Error('只接受后台委托插件提供的任务状态');
  const db = ctx.get('storage')?.db;
  if (!db) return;
  const owner = { ctx, read };
  ctx.effect(() => {
    if (readers.has(db)) throw new Error('已有后台任务状态提供者');
    readers.set(db, owner);
    return () => { if (readers.get(db) === owner) readers.delete(db); };
  });
}

/** Only for the double-confirmed, one-direction dialog. Non-text, clock,
 * ownership, binding and current route checks are all independent of pairing. */
export function verifiedTaskProgress(db: Database, input: TaskQuery): string | undefined {
  const provider = readers.get(db);
  const scope = parseScopeKey(input.scopeKey);
  if (!provider || !scope || scope.chatType !== 'private' || !['qq', 'telegram'].includes(scope.network)
    || scope.targetId !== input.senderId || !/^[1-9]\d{0,19}$/.test(input.senderId)
    || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.taskId) || !Number.isSafeInteger(input.now) || input.now <= 0) return;
  const { ctx } = provider;
  try {
    if (ctx.get('storage')?.db !== db) return;
    const platform = ctx.get('platform');
    const governance = ctx.get('governance');
    const personas = ctx.get('cognitive')?.personas;
    if (!platform || !governance || !personas) return;
    const adapterId = scope.network === 'qq' ? 'onebot' : 'telegram';
    const session = scope.network === 'qq' ? `private:${input.senderId}` : input.scopeKey;
    if (governance.permitsPrivateInteraction?.(session, input.senderId, adapterId) !== true) return;
    const rule = governance.getRule(session, 'private');
    if (rule?.enabled === false || rule?.mode === 'deny' || rule?.disabledPlugins?.includes('ext-subagent')) return;
    const key = platform.scopeKeyForSession(adapterId, session);
    if (key !== input.scopeKey) return;
    const persona = rule?.personaId ? personas.get(rule.personaId) : boundOrDefaultPersona(personas, key);
    if (!persona || persona.id !== input.personaId || persona.memoryMode !== 'shared' || persona.toolMode === 'none'
      || (persona.toolMode === 'selected' && !persona.selectedTools.includes('dispatch_background_task'))) return;
    const adapter = platform.listAdapters().find(a => a.id === adapterId && a.network === scope.network);
    if (!adapter) return;
    const gate = adapterId === 'onebot' ? ctx.bail('platform/delivery-gate', adapterId) : undefined;
    const accountId = adapterId === 'onebot' ? (gate?.ready && !gate.signal.aborted && gate.accountId) : adapter.selfId;
    if (!accountId || !/^[1-9]\d{0,19}$/.test(accountId) || accountId === input.senderId
      || (adapter.selfId && adapter.selfId !== accountId)) return;
    const row = provider.read(Object.freeze({ ...input, adapterId, accountId }));
    const status = row && states.get(row.status);
    if (!row || !status) return;
    if (row.status === 'queued' || row.status === 'running') return `后台任务：${status}`;
    return `后台任务：${status}，${delivery.get(row.delivery ?? '') ?? '送达情况未知'}`;
  } catch { return; }
}
