import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { ScopeKey, Visibility } from '../contracts.ts';
import { portraitSpecs, type PortraitField, type PortraitHistoryEntry } from '../shared/portrait-fields.ts';
import { getLedgerMeta, setLedgerMetaValue } from './schema.ts';
import { parseScopeKey } from './scope-key.ts';

export interface PortraitJournal {
  revision: number;
  protectedFields: PortraitField[];
  suggestionsEnabled: boolean;
  history: PortraitHistoryEntry[];
  dismissed: string[];
}

type Policy = Partial<Pick<PortraitJournal, 'protectedFields' | 'suggestionsEnabled' | 'dismissed'>>;
type Origin = Pick<PortraitHistoryEntry, 'source' | 'claimIds'>;
type Block = { content: string; visibility: Visibility };
const origins = new WeakMap<Database, { scopeKey: ScopeKey; field: PortraitField; origin: Origin }>();
const sources = new Set(['manual', 'review', 'block', 'suggestion', 'restore']);
const maxBytes = 512 * 1024;

export class InvalidPortraitState extends Error {}

function invalid(): never { throw new InvalidPortraitState('invalid portrait journal'); }

function storageKey(scopeKey: ScopeKey, uid?: string) {
  const scope = parseScopeKey(scopeKey);
  if (!scope || scope.network === 'persona' || scopeKey.length > 512 || (uid !== undefined &&
    (scope.chatType !== 'group' || typeof uid !== 'string' || !/^[A-Za-z0-9_.@-]{1,128}$/.test(uid)))) invalid();
  return `portrait-journal:1:${JSON.stringify([scopeKey, uid ?? null])}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function uniqueStrings(items: unknown, max: number, valid: (item: string) => boolean): items is string[] {
  return Array.isArray(items) && items.length <= max && new Set(items).size === items.length
    && items.every(item => typeof item === 'string' && valid(item));
}

function validEntry(item: unknown): item is PortraitHistoryEntry {
  if (!record(item) || Object.keys(item).some(k => !['id', 'at', 'field', 'before', 'after', 'source', 'claimIds'].includes(k))) return false;
  const spec = portraitSpecs.find(s => s.id === item.field);
  return !!spec && typeof item.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.id)
    && typeof item.at === 'number' && Number.isSafeInteger(item.at) && item.at >= 0 && item.at <= 8.64e15
    && typeof item.source === 'string' && sources.has(item.source)
    && [item.before, item.after].every(value => typeof value === 'string' && !value.includes('\0') && value.length <= spec.limit)
    && (item.claimIds === undefined || uniqueStrings(item.claimIds, 32, id => !!id.trim() && id.length <= 512 && !id.includes('\0')));
}

// Keep a binding inside the value too: a renamed/misplaced record must not surface another person's history.
function validate(raw: unknown, scopeKey: ScopeKey, uid?: string): PortraitJournal {
  if (!record(raw) || Object.keys(raw).length !== 7 || raw.scopeKey !== scopeKey || raw.uid !== (uid ?? null)
    || typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1
    || !uniqueStrings(raw.protectedFields, portraitSpecs.length, id => portraitSpecs.some(spec => spec.id === id))
    || typeof raw.suggestionsEnabled !== 'boolean' || !uniqueStrings(raw.dismissed, 100, hash => /^[0-9a-f]{64}$/.test(hash))
    || !Array.isArray(raw.history) || raw.history.length > 30 || !raw.history.every(validEntry)
    || new Set(raw.history.map(item => item.id)).size !== raw.history.length) invalid();
  return {
    revision: raw.revision, protectedFields: raw.protectedFields as PortraitField[], suggestionsEnabled: raw.suggestionsEnabled,
    dismissed: raw.dismissed, history: raw.history,
  };
}

export function readPortraitJournal(db: Database, scopeKey: ScopeKey, uid?: string): PortraitJournal {
  const raw = getLedgerMeta(db, storageKey(scopeKey, uid));
  if (raw === undefined) return { revision: 0, protectedFields: [], suggestionsEnabled: true, history: [], dismissed: [] };
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxBytes) invalid();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { invalid(); }
  return validate(value, scopeKey, uid);
}

function persist(db: Database, scopeKey: ScopeKey, uid: string | undefined, journal: PortraitJournal): PortraitJournal {
  const data = { ...journal, scopeKey, uid: uid ?? null, revision: journal.revision + 1 };
  const result = validate(data, scopeKey, uid);
  const raw = JSON.stringify(data);
  if (Buffer.byteLength(raw) > maxBytes) invalid();
  setLedgerMetaValue(db, storageKey(scopeKey, uid), raw);
  return result;
}

export function isPortraitLocked(db: Database, scopeKey: ScopeKey, blockKey: string, uid?: string): boolean {
  const spec = portraitSpecs.find(item => item.key === blockKey);
  return !!spec && readPortraitJournal(db, scopeKey, uid).protectedFields.includes(spec.id);
}

export function portraitSuggestionsEnabled(db: Database, scopeKey: ScopeKey, uid?: string): boolean {
  return readPortraitJournal(db, scopeKey, uid).suggestionsEnabled;
}

export function updatePortraitPolicy(db: Database, scopeKey: ScopeKey, uid: string | undefined, patch: Policy): PortraitJournal {
  if (!record(patch) || Object.keys(patch).some(key => !['protectedFields', 'suggestionsEnabled', 'dismissed'].includes(key))) invalid();
  return db.transaction(() => {
    const current = readPortraitJournal(db, scopeKey, uid);
    const next = { ...current, ...patch };
    if (Array.isArray(next.dismissed)) next.dismissed = next.dismissed.slice(0, 100);
    const saved = persist(db, scopeKey, uid, next);
    if (!uid) {
      // A paused or protected draft cannot become actionable again by unlocking later.
      const expire = db.prepare(`UPDATE memory_review_queue SET status='stale', resolved_at=?
        WHERE scope_key=? AND persona_id IS NULL AND visibility=? AND kind='core_block_proposal'
          AND status='pending' AND dedupe_key=?`);
      const visibility = parseScopeKey(scopeKey)?.chatType === 'group' ? 'group_shared' : 'private';
      for (const spec of portraitSpecs) {
        if (!saved.suggestionsEnabled || saved.protectedFields.includes(spec.id)) expire.run(Date.now(), scopeKey, visibility, spec.key);
      }
    }
    return saved;
  }).immediate();
}

export function recordPortraitEvent(db: Database, scopeKey: ScopeKey, uid: string | undefined,
  event: Omit<PortraitHistoryEntry, 'id' | 'at'>): void {
  db.transaction(() => {
    const journal = readPortraitJournal(db, scopeKey, uid);
    if (journal.protectedFields.includes(event.field)) throw new Error('portrait field locked');
    if (!journal.suggestionsEnabled && (event.source === 'review' || event.source === 'suggestion')) {
      throw new Error('portrait suggestions disabled');
    }
    const item = { ...event, id: randomUUID(), at: Date.now() };
    if (!validEntry(item)) invalid();
    if (event.before === event.after) return;
    journal.history = [item, ...journal.history.slice(0, 29)];
    persist(db, scopeKey, uid, journal);
  }).immediate();
}

/** Synchronous scoped provenance. Never take a source or claim ID from arbitrary core-block metadata. */
export function withPortraitOrigin<T>(db: Database, scopeKey: ScopeKey, field: PortraitField, origin: Origin, fn: () => T): T {
  const previous = origins.get(db);
  origins.set(db, { scopeKey, field, origin });
  try { return fn(); } finally {
    if (previous) origins.set(db, previous);
    else origins.delete(db);
  }
}

/** Caller owns the core-block transaction. Never publish private/persona data through the shared journal. */
export function journalCoreChange(db: Database, scopeKey: ScopeKey, key: string, personaId: string | undefined,
  oldBlock?: Block, newBlock?: Block): void {
  const spec = portraitSpecs.find(item => item.key === key);
  if (!spec || personaId) return;
  if (personaId === '') invalid();
  const visibility = parseScopeKey(scopeKey)?.chatType === 'group' ? 'group_shared' : 'private';
  const value = (block?: Block) => block?.visibility === visibility && block.content.length <= spec.limit
    && !block.content.includes('\0') ? block.content : '';
  const context = origins.get(db);
  const origin = context?.scopeKey === scopeKey && context.field === spec.id ? context.origin : { source: 'block' as const };
  recordPortraitEvent(db, scopeKey, undefined, { ...origin, field: spec.id, before: value(oldBlock), after: value(newBlock) });
}
