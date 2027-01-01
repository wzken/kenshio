import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { validateProactiveConfig, validProactiveTimezone } from '../engine/proactive/validation.ts';
import { readCare } from '../ledger/care.ts';
import { readConnectionBook } from '../ledger/connection.ts';
import { dreamSchedulerFor } from '../ledger/dream-scheduler.ts';
import { readLedgerCursor } from '../ledger/maintenance-store.ts';
import { readPortraitJournal } from '../ledger/portrait-journal.ts';
import { readRecallPolicy } from '../ledger/recall-policy.ts';
import { retentionClause, retentionColumns, retentionScore, type RetentionRow } from '../ledger/retention.ts';
import { assertLedgerLayout, LEDGER_SCHEMA_VERSION } from '../ledger/schema.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import type { MaintenanceModule, MaintenancePreview, MaintenanceReport, MaintenanceRow, MaintenanceTarget } from '../shared/memory-maintenance.ts';
import { error } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

type Inspection = { db: Database; privacy: PrivacyWall; scopeKey: ScopeKey; now: number };
interface Checked { row: MaintenanceRow; fingerprint: string; write?: () => number }
const titles: Record<MaintenanceModule, string> = {
  recall: '召回预算', retention: '事实优先级', episodes: '手动情景整理进度', reconciliation: '手动事实整合进度',
  timezone: '主动策略时区', portrait: '会话画像与历史', connection: '经历与短期状态', care: '私聊关心设置',
};
const titlesByPreset = { baseline: '默认', balanced: '均衡', compact: '精简', lean: '极简' };
const modes = { auto: '自动', boost: '已提高', lower: '已降低' };
const pageSize = 25;
const previews = new WeakMap<Database, Map<string, { fingerprint: string; expiresAt: number }>>();
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const validSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const adjustable = (value: unknown) => validSeq(value) && value < Number.MAX_SAFE_INTEGER;
const invalid = () => error(400, '请核对会话、检查项和确认信息。');
const stale = () => error(409, '检查项已变化、正在整理或预览已失效，请刷新后重新核对。');
const ok = (body: unknown): StudioApiResponse => ({ status: 200, headers: { 'Cache-Control': 'no-store' }, body });

/** Only fix the two clock fields. Never normalize an invalid policy into a new set of permissions. */
function timeZoneRepair(raw: string) {
  const value: unknown = JSON.parse(raw);
  if (!record(value)) throw new Error('Invalid proactive policy');
  const validation = validateProactiveConfig(value);
  if ('input' in validation) return;
  if (!validation.invalidTimezone) throw new Error('Invalid proactive policy');
  const quiet = value.quietHours;
  if ('timezone' in value && !validProactiveTimezone(value.timezone)) value.timezone = 'UTC';
  if (record(quiet) && 'timezone' in quiet && !validProactiveTimezone(quiet.timezone)) quiet.timezone = 'UTC';
  if ('error' in validateProactiveConfig(value)) throw new Error('Invalid proactive policy');
  value.enabled = false;
  return JSON.stringify(value);
}

/** Never return the underlying DB row. Diagnostics are projected to allowlisted values and counts. */
function inspect({ db, privacy, scopeKey, now }: Inspection, target: MaintenanceTarget, fact?: RetentionRow): Checked {
  const { module, seq } = target;
  const title = titles[module] + (seq ? ` #${seq}` : '');
  const row: MaintenanceRow = { ...target, title, state: 'default', detail: '无单独设置' };
  let source: unknown;
  let write: Checked['write'];
  const result = (): Checked => ({ row, write, fingerprint: createHash('sha256')
    .update(JSON.stringify([scopeKey, module, seq, source, row.state, row.impact])).digest('hex') });
  const invalidRow = () => { row.state = 'invalid'; row.detail = '记录格式或关联异常，未改动原数据'; };
  try {
    switch (module) {
      case 'recall': {
        const data = db.prepare<[ScopeKey], { revision: number }>(`SELECT preset,previous,revision,updated_at,report_id
          FROM memory_policies WHERE scope_key=?`).get(scopeKey);
        source = data;
        try {
          const policy = readRecallPolicy(db, scopeKey);
          row.state = data ? 'ok' : 'default';
          row.detail = `${titlesByPreset[policy.id]} · ${policy.limit} 条 / ${policy.charBudget} 字符`;
          if (policy.id === 'baseline' && !policy.previous) return result();
        } catch { invalidRow(); }
        if (data && adjustable(data.revision)) {
          row.impact = '仅恢复本会话的默认召回预算（8 条 / 2000 字符），清除上一档与评测关联。下轮生效，不会删除记忆。';
          write = () => db.prepare(`UPDATE memory_policies SET preset='baseline', previous=NULL, report_id=NULL,
            revision=revision+1, updated_at=? WHERE scope_key=? AND revision=?`).run(now, scopeKey, data.revision).changes;
        }
        break;
      }
      case 'retention': {
        if (!seq) throw new Error('Missing sequence');
        const data = fact ?? retentionRows({ db, privacy, scopeKey, now }, 0, seq)[0];
        if (!data || data.preferenceScope !== scopeKey || data.preferenceAtom !== data.id) { invalidRow(); break; }
        source = data;
        try {
          const { mode } = retentionScore(scopeKey, data, now);
          row.state = 'ok'; row.detail = modes[mode];
          if (mode === 'auto') return result();
        } catch { invalidRow(); }
        if (adjustable(data.preferenceRevision)) {
          row.impact = `仅将 #${seq} 的召回优先级恢复为自动，不改变原话、可见性、有效期或访问次数。`;
          write = () => db.prepare(`UPDATE memory_retention SET mode='auto', revision=revision+1, updated_at=?
            WHERE scope_key=? AND atom_seq=? AND atom_id=? AND revision=?`).run(now, scopeKey, seq, data.id, data.preferenceRevision).changes;
        }
        break;
      }
      case 'episodes': case 'reconciliation': {
        const data = db.prepare<unknown[], { last_seq: number; updated_at: number }>(`SELECT last_seq, updated_at FROM maintenance_cursors
          WHERE stage=? AND scope_key=? AND persona_id=''`).get(module, scopeKey);
        if (!data) { row.detail = '尚未记录进度'; break; }
        source = data;
        try {
          const pos = readLedgerCursor(db, module, scopeKey);
          row.state = 'ok'; row.detail = pos ? `上次检查至 #${pos}` : '下次从头检查';
          if (!pos) return result();
        } catch { invalidRow(); }
        const scheduler = dreamSchedulerFor(db);
        if (scheduler && !scheduler.snapshot(scopeKey).busy) {
          row.impact = '仅将本会话该项手动整理进度归零。不会启动整理或修改自动计划；下次手工整理可能重新检查旧记录并产生费用。';
          write = () => db.prepare(`UPDATE maintenance_cursors SET last_seq=0, updated_at=?
            WHERE stage=? AND scope_key=? AND persona_id=''`).run(now, module, scopeKey).changes;
        } else row.detail += ' · 整理服务忙碌或未开启';
        break;
      }
      case 'timezone': {
        const data = db.prepare<[ScopeKey], { config_json: string; updated_at: number }>(
          'SELECT config_json,updated_at FROM proactive_config WHERE scope_key=?').get(scopeKey);
        if (!data) break;
        if (typeof data.config_json !== 'string' || data.config_json.length > 65536) throw new Error('Unknown policy');
        source = data;
        const repair = timeZoneRepair(data.config_json);
        if (!repair) { row.state = 'ok'; row.detail = '本会话已保存的策略格式正常'; break; }
        row.state = 'invalid'; row.detail = '主动策略时区无效，联系已阻止';
        row.impact = '仅将无效的时区改为 UTC，并关闭本会话的主动回复。其他设置、允许范围与预约授权保持原样；核对后才可另行启用。';
        write = () => db.prepare(`UPDATE proactive_config SET config_json=?, updated_at=?
          WHERE scope_key=? AND config_json=? AND updated_at=?`).run(repair, now, scopeKey, data.config_json, data.updated_at).changes;
        break;
      }
      case 'portrait': {
        const journal = readPortraitJournal(db, scopeKey);
        if (journal.revision) { row.state = 'ok'; row.detail = `${journal.history.length} 次变更 · ${journal.protectedFields.length} 项受保护`; }
        break;
      }
      case 'connection': {
        const book = readConnectionBook(db, scopeKey);
        if (book.revision) { row.state = 'ok'; row.detail = `已核对 ${book.items.length} 个标记的结构`; }
        break;
      }
      case 'care': {
        const care = readCare(db, scopeKey);
        if (care.revision) { row.state = 'ok'; row.detail = !care.managed ? '未接管' : care.policy.enabled ? '已启用，仍需本人确认' : '已暂停'; }
        break;
      }
    }
  } catch { invalidRow(); delete row.impact; write = undefined; }
  return result();
}

function retentionRows({ db, privacy, scopeKey, now }: Inspection, after: number, seq?: number) {
  const filter = retentionClause(privacy, scopeKey, now);
  return db.prepare<unknown[], RetentionRow>(`SELECT ${retentionColumns} FROM memory_retention p JOIN atoms a ON p.atom_seq=a.seq
    WHERE p.scope_key=? AND p.atom_seq ${seq ? '=' : '>'} ? AND ${filter.sql} ORDER BY p.atom_seq LIMIT ?`)
    .all(scopeKey, seq ?? after, ...filter.params, seq ? 1 : pageSize + 1);
}

function structure(db: Database) {
  try { return assertLedgerLayout(db) === 'current'; } catch { return false; }
}

function report(db: Database, privacy: PrivacyWall, scopeKey: ScopeKey | undefined, now: number, after: number): MaintenanceReport {
  const overview: MaintenanceReport = { scopeKey: scopeKey ?? null, checkedAt: now, structure: structure(db), rows: [], next: null, history: [] };
  if (!scopeKey || !overview.structure) return overview;
  const ctx = { db, privacy, scopeKey, now };
  const modules: MaintenanceModule[] = ['recall','episodes','reconciliation','timezone','portrait','connection'];
  if (parseScopeKey(scopeKey)?.chatType === 'private') modules.push('care');
  overview.rows = modules.map(module => inspect(ctx, { module }).row);
  const facts = retentionRows(ctx, after);
  if (facts.length > pageSize) overview.next = facts[pageSize - 1]!.seq;
  for (const fact of facts.slice(0, pageSize)) overview.rows.push(inspect(ctx, { module: 'retention', seq: fact.seq }, fact).row);
  const logs = db.prepare<[ScopeKey], { module: MaintenanceModule; seq: number | null; at: number }>(
    `SELECT module, atom_seq AS seq, created_at AS at FROM memory_maintenance_audit WHERE scope_key=? ORDER BY memory_maintenance_audit.seq DESC LIMIT 20`)
    .all(scopeKey);
  overview.history = logs.map(({ module, seq, at }) => ({ module, ...(seq ? { seq } : {}), at }));
  return overview;
}

/** Session and same-origin guards are owned by the Studio route. This controller accepts
 * no SQL, arbitrary keys, file paths or unstructured replacement data. */
export function memoryMaintenance({ db, cognitive }: CognitiveApiOptions, request: StudioApiRequest): StudioApiResponse {
  if (!cognitive) return error(503, '记忆服务不可用');
  const get = request.method === 'GET';
  if (!get && request.method !== 'POST') return error(405, '不支持的操作');
  const input: Record<string, unknown> = (get ? request.query : request.body) ?? {};
  if (!record(input) || (!get && Object.keys(request.query ?? {}).length)) return invalid();
  const { scopeKey: raw, action, module, seq, after, ticket, confirm } = input;
  const only = (...fields: string[]) => Object.keys(input).every(key => key === 'scopeKey' || fields.includes(key));
  const parsed = parseScopeKey(raw);
  if (raw !== undefined && (!parsed || parsed.network === 'persona' || typeof raw !== 'string' || raw.length > 512)) return invalid();
  const scopeKey = raw as ScopeKey | undefined;
  const { privacy } = cognitive;
  try {
    if (get) {
      if (!only('after') || (after !== undefined && (!scopeKey || typeof after !== 'string' || !/^[1-9]\d{0,15}$/.test(after) || !validSeq(Number(after))))) return invalid();
      return ok(db.transaction(() => report(db, privacy, scopeKey, Date.now(), Number(after ?? 0)))());
    }
    if (action === 'check' && only('action')) {
      // A deliberate, explicit local operation, not part of routine page loads. No raw diagnostics leave the server.
      return ok({ scopeKey: scopeKey ?? null, checkedAt: Date.now(), structure: structure(db),
        integrity: db.pragma('quick_check(1)', { simple: true }) === 'ok',
        references: !db.prepare('SELECT 1 FROM pragma_foreign_key_check LIMIT 1').get() });
    }
    if (!scopeKey || typeof module !== 'string' || !Object.hasOwn(titles, module)
      || (module === 'care' && parsed?.chatType !== 'private') || (module === 'retention' ? !validSeq(seq) : seq !== undefined)) return invalid();
    const target: MaintenanceTarget = { module: module as MaintenanceModule, ...(validSeq(seq) ? { seq } : {}) };
    if (action !== 'export' && action !== 'preview' && action !== 'reset') return invalid();
    if (!only('action', 'module', 'seq', ...(action === 'reset' ? ['ticket', 'confirm'] : []))) return invalid();
    if (action === 'reset' && (confirm !== true || typeof ticket !== 'string' || ticket.length !== 36)) return invalid();
    const run = db.transaction(() => {
      const now = Date.now();
      if (!structure(db)) return error(409, '数据结构异常，无法继续。请先检查备份。');
      if (action !== 'export' && cognitive.longTermMode !== 'full') return error(403, '当前模式不允许重置设置');
      const ctx = { db, privacy, scopeKey, now };
      const fact = target.seq ? retentionRows(ctx, 0, target.seq)[0] : undefined;
      if (target.seq && !fact) return error(404, '该记录不可用，请重新选择');
      const { row, fingerprint, write } = inspect(ctx, target, fact);
      if (action === 'export') return ok({ scopeKey, schema: LEDGER_SCHEMA_VERSION, checkedAt: now, row });
      const pending = previews.get(db) ?? new Map();
      for (const [id, preview] of pending) if (preview.expiresAt <= now) pending.delete(id);
      if (action === 'preview') {
        if (!write) return stale();
        const preview: MaintenancePreview = { scopeKey, ticket: randomUUID(), expiresAt: now + 120_000, row };
        if (pending.size >= 12) pending.delete(pending.keys().next().value!);
        pending.set(preview.ticket, { fingerprint, expiresAt: preview.expiresAt });
        previews.set(db, pending);
        return ok(preview);
      }
      const grant = pending.get(String(ticket));
      pending.delete(String(ticket));
      if (!grant || grant.fingerprint !== fingerprint || !write || write() !== 1) return stale();
      db.prepare('INSERT INTO memory_maintenance_audit(scope_key,module,atom_seq,created_at) VALUES(?,?,?,?)')
        .run(scopeKey, module, target.seq ?? null, now);
      return ok({ ok: true, scopeKey, ...target });
    });
    return action === 'reset' ? run.immediate() : run();
  } catch { return error(503, '无法核对或保存维护结果，请检查服务与备份后重试。'); }
}
