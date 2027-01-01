import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { CognitiveLedger, ScopeKey } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { memoryMeta } from '../ledger/source-trust.ts';
import { memberKey, withMemberWrite } from '../ledger/member-portrait.ts';
import { readPortraitJournal, recordPortraitEvent, updatePortraitPolicy, withPortraitOrigin } from '../ledger/portrait-journal.ts';
import { appendInterest, portraitSpecs, type PortraitField, type PortraitSnapshot, type PortraitHistoryEntry } from '../shared/portrait-fields.ts';
import { validPortraitMember } from './memory-portraits.ts';
import { portraitSuggestions } from './portrait-suggestions.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

export function isPortraitClaim(meta: Record<string, unknown>): boolean {
  return meta.portrait === true && meta.sourceTrust === 'admin_explicit' && meta.source === 'studio';
}

function memberPrefix(uid: string, label: string) { return `成员 ${uid} · ${label}：`; }
type Spec = typeof portraitSpecs[number];
type Edit = { spec: Spec; value: string; source: 'manual' | 'suggestion' | 'restore'; claimIds?: string[] };
type Target = { db: Database; cognitive: CognitiveLedger; scopeKey: ScopeKey; uid?: string };
const headers = { 'Cache-Control': 'no-store' };
const conflict = () => error(409, '画像已变化或字段被保护，请重新核对');

// Core blocks and individual facts share a journal format, never a prompt or a member identity.
function snapshot({ db, cognitive, scopeKey, uid }: Target, now: number) {
  const viewer = viewerFor(scopeKey);
  const visibility = viewer.chatType === 'group' ? 'group_shared' : 'private';
  const fields: PortraitSnapshot['fields'] = {};
  const locked: PortraitField[] = [];
  const blocks = new Map<string, { revision: number; meta: string }>();
  const journal = readPortraitJournal(db, scopeKey, uid);
  if (uid) {
    const filter = cognitive.privacy.clause(viewer, 'a');
    const query = db.prepare<unknown[], { id: string; content: string; createdAt: number; meta: string }>(`
      SELECT a.id, a.content, a.created_at AS createdAt, a.meta FROM atoms a
      WHERE a.scope_key = ? AND a.visibility = 'group_shared' AND a.kind = 'claim'
        AND a.subject_key = ? AND a.is_active = 1 AND a.expires_at IS NULL AND ${filter.sql}
      ORDER BY a.seq DESC LIMIT 2`);
    for (const spec of portraitSpecs) {
      const rows = query.all(scopeKey, memberKey(uid, spec.id), ...filter.params);
      const row = rows[0];
      if (!row) continue;
      const prefix = memberPrefix(uid, spec.label);
      if (rows.length !== 1 || !isPortraitClaim(memoryMeta(row.meta)) || !row.content.startsWith(prefix)
        || row.content.length - prefix.length > spec.limit) {
        locked.push(spec.id);
        continue;
      }
      fields[spec.id] = { value: row.content.slice(prefix.length), atomId: row.id, updatedAt: row.createdAt, source: 'manual' };
    }
  } else {
    const filter = cognitive.privacy.clause(viewer, 'b');
    const read = db.prepare<unknown[], { visibility: string; content: string; updatedAt: number; revision: number; meta: string }>(`
      SELECT b.visibility, b.content, b.updated_at AS updatedAt, b.revision, b.meta FROM core_blocks b
      WHERE b.scope_key = ? AND b.key = ? AND ${filter.sql}`);
    for (const spec of portraitSpecs) {
      const row = read.get(scopeKey, spec.key, ...filter.params);
      if (!row) continue;
      if (row.visibility !== visibility || row.content.length > spec.limit) { locked.push(spec.id); continue; }
      const meta = memoryMeta(row.meta);
      blocks.set(spec.key, { revision: row.revision, meta: row.meta });
      fields[spec.id] = { value: row.content, updatedAt: row.updatedAt,
        source: meta.reviewId ? 'review' : meta.portrait ? 'manual' : 'block' };
    }
  }
  // Historical evidence is re-authorized on read, not trusted just because its ID was persisted.
  const filter = cognitive.privacy.clause(viewer, 'a');
  const ids = [...new Set(journal.history.flatMap(entry => entry.claimIds ?? []))];
  const visibleIds = new Set(ids.length ? db.prepare<unknown[], { id: string }>(`SELECT a.id FROM atoms a
    WHERE a.scope_key=? AND a.visibility=? AND a.kind='claim' AND ${filter.sql}
      AND a.id IN (SELECT value FROM json_each(?))`).all(scopeKey, visibility, ...filter.params, JSON.stringify(ids)).map(row => row.id) : []);
  const history = journal.history.filter(entry => !locked.includes(entry.field)).map(entry => ({ ...entry,
    ...(entry.claimIds ? { claimIds: entry.claimIds.filter(id => visibleIds.has(id)) } : {}),
  }));
  for (const { id } of portraitSpecs) {
    const field = fields[id];
    const event = history.find(item => item.field === id);
    if (field && event?.after === field.value) field.source = event.source;
  }
  const { protectedFields, suggestionsEnabled } = journal;
  const suggestions = suggestionsEnabled && cognitive.longTermMode === 'full'
    ? portraitSuggestions(db, cognitive.privacy, scopeKey, uid, now).filter(item => !protectedFields.includes(item.field)
      && !locked.includes(item.field) && !journal.dismissed.includes(item.id) && fields[item.field]?.value !== item.value)
    : [];
  // The version tracks durable state. Candidate IDs are checked separately against fresh evidence at acceptance.
  const version = createHash('sha256').update(JSON.stringify([scopeKey, uid, fields, locked, [...blocks], journal.revision])).digest('hex');
  const result: PortraitSnapshot = { scopeKey, ...(uid ? { uid } : {}), fields, version, locked, protectedFields, suggestionsEnabled, suggestions, history };
  return { result, blocks, journal };
}

type State = ReturnType<typeof snapshot>;
function applyEdits(target: Target, state: State, edits: Edit[]) {
  const { db, cognitive, scopeKey, uid } = target;
  const group = parseScopeKey(scopeKey)?.chatType === 'group';
  const visibility = group ? 'group_shared' : 'private';
  let changedClaim = false;
  for (const { spec, value, source, claimIds } of edits) {
    const previous = state.result.fields[spec.id];
    const before = previous?.value ?? '';
    if (before === value) continue;
    if (uid) {
      withMemberWrite(db, scopeKey, uid, spec.id, () => {
        if (!value && previous?.atomId) {
          cognitive.forgetClaim({ scopeKey, atomId: previous.atomId, reason: '管理员清空群成员画像字段' });
        } else {
          const data = { scopeKey, visibility: 'group_shared' as const, subjectKey: memberKey(uid, spec.id),
            content: memberPrefix(uid, spec.label) + value, sourceAtomIds: claimIds,
            meta: { manual: true, source: 'studio', portrait: true, sourceTrust: 'admin_explicit', portraitOrigin: source } };
          if (previous?.atomId) cognitive.supersede({ ...data, targetAtomId: previous.atomId, evidence: '管理员修正成员画像' });
          else cognitive.appendClaim(data);
          changedClaim = true;
        }
        recordPortraitEvent(db, scopeKey, uid, { field: spec.id, before, after: value, source, ...(claimIds ? { claimIds } : {}) });
      });
    } else {
      withPortraitOrigin(db, scopeKey, spec.id, { source, claimIds }, () => {
        if (!value) {
          if (!cognitive.coreBlocks.remove(scopeKey, spec.key)) throw new Error('missing block');
          return;
        }
        const prior = state.blocks.get(spec.key);
        const meta = prior ? JSON.parse(prior.meta) as Record<string, unknown> : {};
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('invalid block');
        delete meta.reviewId;
        delete meta.previousContent;
        cognitive.coreBlocks.upsert({ scopeKey, visibility, key: spec.key, content: value,
          label: group ? spec.groupLabel : spec.label, expectedRevision: prior?.revision ?? 0, meta: { ...meta, portrait: true } });
        db.prepare(`UPDATE memory_review_queue SET status='stale', resolved_at=? WHERE scope_key=? AND persona_id IS NULL
          AND visibility=? AND kind='core_block_proposal' AND dedupe_key=? AND status='pending'`)
          .run(Date.now(), scopeKey, visibility, spec.key);
      });
    }
  }
  return changedClaim;
}

function change(target: Target, state: State, body: Record<string, unknown>): StudioApiResponse | boolean {
  const { db, scopeKey, uid } = target;
  const { result, journal } = state;
  const { version, changes, confirmClear, action, id, field } = body;
  const keys = (...names: string[]) => Object.keys(body).every(key => ['scopeKey', 'uid', 'version', ...names].includes(key));
  const invalid = () => error(400, '画像操作或字段无效，请重新核对');
  if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) return invalid();
  if (version !== result.version) return conflict();
  const edits: Edit[] = [];
  if (action === 'enable' || action === 'disable') {
    if (!keys('action')) return invalid();
    const enabled = action === 'enable';
    if (enabled === journal.suggestionsEnabled) return conflict();
    updatePortraitPolicy(db, scopeKey, uid, { suggestionsEnabled: enabled });
    return false;
  }
  if (action === 'lock' || action === 'unlock') {
    const spec = portraitSpecs.find(s => field === s.id);
    if (!spec || !keys('action', 'field')) return invalid();
    if ((action === 'lock') === journal.protectedFields.includes(spec.id) || (action === 'lock' && result.locked.includes(spec.id))) return conflict();
    const protectedFields = action === 'lock' ? [...journal.protectedFields, spec.id] : journal.protectedFields.filter(key => key !== spec.id);
    updatePortraitPolicy(db, scopeKey, uid, { protectedFields });
    return false;
  }
  if (action === 'accept' || action === 'append' || action === 'dismiss') {
    if (!keys('action', 'id') || typeof id !== 'string') return invalid();
    const item = result.suggestions.find(s => s.id === id);
    if (!item) return { status: 409, body: { code: 'suggestion_stale', error: '原建议已失效，请刷新核对最新证据' } };
    const spec = portraitSpecs.find(s => s.id === item.field);
    const value = action === 'append' ? item.field === 'interests' && appendInterest(result.fields.interests?.value, item.value) : item.value;
    if (!spec || !value || !value.trim() || value.length > spec.limit) return invalid();
    if (action !== 'dismiss') edits.push({ spec, value, source: 'suggestion', claimIds: item.claimIds });
  } else if (action === 'restore') {
    if (!keys('action', 'id', 'confirmClear') || typeof id !== 'string') return invalid();
    const event: PortraitHistoryEntry | undefined = result.history.find(entry => entry.id === id);
    if (!event) return conflict();
    const spec = portraitSpecs.find(s => s.id === event.field);
    if (!spec || event.before.length > spec.limit || confirmClear !== !event.before) return invalid();
    if ((result.fields[event.field]?.value ?? '') === event.before) return conflict();
    edits.push({ spec, value: event.before, source: 'restore' });
  } else {
    if (!keys('changes', 'confirmClear') || !changes || typeof changes !== 'object' || Array.isArray(changes)
      || !Object.keys(changes).length) return invalid();
    for (const [key, value] of Object.entries(changes)) {
      const spec = portraitSpecs.find(item => item.id === key);
      if (!spec || typeof value !== 'string' || value.includes('\0') || value.length > spec.limit) return invalid();
      edits.push({ spec, value: value.trim(), source: 'manual' });
    }
    if (typeof confirmClear !== 'boolean' || confirmClear !== edits.some(edit => !edit.value)) return error(400, '请核对并确认清空的字段');
  }
  if (edits.some(({ spec }) => result.locked.includes(spec.id) || result.protectedFields.includes(spec.id))) return conflict();
  if ((action === 'accept' || action === 'append' || action === 'dismiss') && typeof id === 'string') {
    updatePortraitPolicy(db, scopeKey, uid, { dismissed: [id, ...journal.dismissed] });
  }
  return applyEdits(target, state, edits);
}

export function portraitFields(db: Database, cognitive: CognitiveLedger, request: StudioApiRequest,
  backfill?: CognitiveApiOptions['backfill']): StudioApiResponse {
  const writing = request.method === 'PUT';
  const input: Record<string, unknown> = (writing ? request.body : request.query) ?? {};
  const { scopeKey: raw, uid } = input;
  const scope = parseScopeKey(raw);
  if (!scope || scope.network === 'persona' || typeof raw !== 'string' || raw.length > 512
    || (!writing && Object.keys(input).some(key => !['scopeKey', 'uid'].includes(key)))
    || (uid !== undefined && (typeof uid !== 'string' || !/^[A-Za-z0-9_.@-]{1,128}$/.test(uid) || scope.chatType !== 'group'))) {
    return error(400, '请选择明确的对话空间和画像对象');
  }
  const scopeKey = raw as ScopeKey;
  const target = { db, cognitive, scopeKey, uid };
  let changedClaim = false;
  const work = db.transaction((): StudioApiResponse => {
    if (writing && cognitive.longTermMode !== 'full') return error(403, '长期记忆写入已关闭');
    if (uid && !validPortraitMember(db, cognitive.privacy, scopeKey, uid)) return error(404, '当前会话中没有可核实的成员');
    const state = snapshot(target, Date.now());
    if (!writing) return { status: 200, body: state.result, headers };
    const outcome = change(target, state, input);
    if (typeof outcome !== 'boolean') return outcome;
    changedClaim = outcome;
    return { status: 200, body: snapshot(target, Date.now()).result, headers };
  });
  try {
    const response = writing ? work.immediate() : work();
    if (changedClaim) backfill?.kick();
    return response;
  } catch {
    return error(500, '无法确认画像状态，请刷新并核对数据');
  }
}
