import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  CognitiveLedger,
  DeliveryReceipt,
  EffectDispatcher,
  EffectOutcome,
  Endpoint,
  KernelEffect,
  OutboundMessage,
  PersonaStore,
  PlatformManager,
  PrivacyWall,
  ScopeKey,
  Visibility,
} from '../contracts.ts';
import { indexAtomFts } from '../ledger/indexes.ts';
import { parseScopeKey, SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { isMemoryRestricted } from '../ledger/memory-consent.ts';
import { replySourceHold } from '../ledger/turn-continuity.ts';
import { canonicalJson } from './canonical-json.ts';
import { raceWithSignal } from './timeout.ts';

export interface EffectDispatcherOptions {
  db: Database;
  platform?: Pick<PlatformManager, 'deliver'>;
  personas?: PersonaStore;
  privacy?: PrivacyWall;
  now?: () => number;
  lifetime?: AbortSignal;
  learning?: boolean;
  memory?: Pick<CognitiveLedger, 'appendClaim' | 'supersede' | 'link'>;
}

function visibilityFor(scopeKey: ScopeKey): Visibility {
  const scope = parseScopeKey(scopeKey);
  if (!scope) throw new Error('Invalid effect scopeKey');
  return scope.chatType === 'group' ? 'group_shared' : 'private';
}

function textOf(content: OutboundMessage): string {
  if (content.text && content.text.trim()) return content.text;
  if (content.segments?.length) return content.segments.join('');
  if (content.forwardNodes?.length) return content.forwardNodes.map((node) => node.text ?? '').join('\n');
  if (content.images?.length) return '[图片]';
  if (content.records?.length) return '[语音]';
  return '';
}

function insertUtterance(
  db: Database,
  input: {
    scopeKey: ScopeKey;
    content: string;
    meta: Record<string, unknown>;
    sessionOnly?: boolean;
    adapterId?: string;
    createdAt: number;
    id?: string;
    personaId?: string;
  },
): { id: string; seq: number } {
  const id = input.id ?? `effect-${randomUUID()}`;
  const visibility = visibilityFor(input.scopeKey);
  const sessionOnly = input.sessionOnly || isMemoryRestricted(db, input.scopeKey, input.content);
  const info = db
    .prepare(
      `INSERT INTO atoms
         (id, kind, scope_key, visibility, content, meta, created_at, persona_id, adapter_id)
       VALUES (?, 'utterance', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.scopeKey, visibility, input.content, JSON.stringify(sessionOnly
      ? { ...input.meta, sessionOnly: true } : input.meta), input.createdAt, input.personaId ?? null, input.adapterId ?? null);
  const seq = Number(info.lastInsertRowid);
  if (!sessionOnly) indexAtomFts(db, { seq, content: input.content });
  return { id, seq };
}

const OUTBOX_STALE_MS = 120_000;
const TRANSPORT_KEY_PREFIX = 'message.deliver:';
export const TRANSPORT_OUTBOX_MAX_ROWS = 50_000;

// The kernel shares its SQLite connection between the dispatcher and background GC.
const activeOutboxRows = new WeakMap<Database, Set<number>>();

export function pruneTransportOutbox(db: Database, cutoff: number): number {
  return db.prepare(
    `DELETE FROM effect_outbox
     WHERE idempotency_key GLOB 'message.deliver:*' AND updated_at < ?
       AND rowid NOT IN (SELECT value FROM json_each(?))`,
  ).run(cutoff, JSON.stringify([...(activeOutboxRows.get(db) ?? [])])).changes;
}

interface ReplySnapshot {
  sessionOnly?: boolean;
  scopeKey: ScopeKey;
  text: string;
  adapterId?: string;
  personaId?: string;
  impulseId?: string;
  sourceImpulseIds?: readonly string[];
  followupAtomIds?: readonly string[];
}

function readReplySnapshot(raw: string | null): ReplySnapshot | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<ReplySnapshot> | null;
    if (!value || typeof value.scopeKey !== 'string' || !SAFE_SCOPE_KEY_RE.test(value.scopeKey)
      || typeof value.text !== 'string'
      || (value.sessionOnly !== undefined && typeof value.sessionOnly !== 'boolean')
      || [value.adapterId, value.personaId, value.impulseId].some((field) => field !== undefined && typeof field !== 'string')
      || (value.sourceImpulseIds !== undefined && (!Array.isArray(value.sourceImpulseIds)
        || !value.sourceImpulseIds.every(id => typeof id === 'string' && id.length > 0)))
      || (value.followupAtomIds !== undefined && (!Array.isArray(value.followupAtomIds)
        || !value.followupAtomIds.every((id) => typeof id === 'string')))) return undefined;
    return value as ReplySnapshot;
  } catch {
    return undefined;
  }
}

/** 同一条 effect 在重试时必须得到同一个键：impulseId + 投递参数指纹。 */
function idempotencyKeyOf(effect: Extract<KernelEffect, { type: 'reply.send' }>): string {
  if (effect.idempotencyKey) return effect.idempotencyKey.slice(0, 200);
  const { scopeKey, deliveryScopeKey, adapterId, threadId, replyToMessageId, content } = effect;
  const digest = createHash('sha256')
    .update(canonicalJson([deliveryScopeKey ?? scopeKey, adapterId, threadId, replyToMessageId, content]))
    .digest('hex')
    .slice(0, 24);
  return `${effect.impulseId ?? 'anon'}:${digest}`;
}

/** 已投递但跨进程重启：用 outbox 记录复原一份"等价回执"，避免重复调用平台。 */
function receiptFromRow(
  scopeKey: ScopeKey,
  adapterId: string,
  messageId: string | null,
): DeliveryReceipt {
  return {
    ok: true,
    adapterId,
    endpoint: '' as Endpoint,
    scopeKey,
    ...(messageId ? { messageId } : {}),
    degraded: [],
    latencyMs: 0,
  };
}

function ackFollowups(db: Database, ids: readonly string[] | undefined, now: number): void {
  for (const id of ids ?? []) {
    const row = db.prepare('SELECT directive_json FROM atoms WHERE id = ?').get(id) as
      | { directive_json: string | null }
      | undefined;
    if (!row?.directive_json) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.directive_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    parsed.status = 'acked';
    parsed.ackedAt = now;
    db.prepare('UPDATE atoms SET directive_json = ? WHERE id = ?').run(JSON.stringify(parsed), id);
  }
}

export function createEffectDispatcher(options: EffectDispatcherOptions): EffectDispatcher {
  const now = options.now ?? (() => Date.now());
  const lifetime = options.lifetime;
  const outbox = options.db;
  const memory = options.memory ?? createCognitiveLedger(outbox);
  const activeRows = activeOutboxRows.get(outbox) ?? new Set<number>();
  activeOutboxRows.set(outbox, activeRows);

  async function execute(effect: KernelEffect, signal?: AbortSignal): Promise<EffectOutcome> {
    if (signal?.aborted || lifetime?.aborted) return { effect, ok: false, atomIds: [], error: 'delivery_cancelled' };
    const createdAt = now();
    try {
      if ('scopeKey' in effect && !SAFE_SCOPE_KEY_RE.test(effect.scopeKey)) {
        return { effect, ok: false, atomIds: [], error: 'invalid conversation scope' };
      }
      if (effect.type === 'reply.send' && effect.deliveryScopeKey && !SAFE_SCOPE_KEY_RE.test(effect.deliveryScopeKey)) {
        return { effect, ok: false, atomIds: [], error: 'invalid delivery scope' };
      }
      if (options.learning === false && (
        (effect.type === 'memory.upsert' && effect.atomKind !== 'utterance')
        || effect.type === 'memory.supersede' || effect.type === 'graph.upsert'
      )) return { effect, ok: false, atomIds: [], error: 'memory_learning_disabled' };
      switch (effect.type) {
        case 'reply.send':
        case 'message.deliver': {
          const reply = effect.type === 'reply.send' ? effect : undefined;
          const scopeKey = reply?.deliveryScopeKey ?? effect.scopeKey;
          const { adapterId, threadId } = effect;
          const key = reply
            ? idempotencyKeyOf(reply)
            : `${TRANSPORT_KEY_PREFIX}${createHash('sha256').update(JSON.stringify([adapterId, effect.idempotencyKey])).digest('hex')}`;
          const failure = (error: string, receipt?: DeliveryReceipt): EffectOutcome => ({
            effect, ok: false, atomIds: [], error, ...(receipt ? { receipt } : {}),
          });
          const content = effect.content;
          const replySnapshot = reply ? JSON.stringify({
            ...(options.learning === false || isMemoryRestricted(outbox, reply.scopeKey, textOf(content)) ? { sessionOnly: true } : {}),
            scopeKey: reply.scopeKey,
            text: textOf(content),
            adapterId,
            personaId: reply.personaId,
            impulseId: reply.impulseId,
            sourceImpulseIds: reply.sourceImpulseIds,
            followupAtomIds: reply.followupAtomIds,
          } satisfies ReplySnapshot) : null;
          const claimSql = `INSERT OR IGNORE INTO effect_outbox
            (scope_key, idempotency_key, status, created_at, updated_at, reply_snapshot)`;
          const claimed = !options.platform ? false : reply
            ? outbox.prepare(`${claimSql} VALUES (?, ?, 'sending', ?, ?, ?)`)
              .run(scopeKey, key, createdAt, createdAt, replySnapshot).changes === 1
            : outbox.prepare(`${claimSql}
                SELECT ?, ?, 'sending', ?, ?, NULL WHERE (
                  SELECT COUNT(*) FROM effect_outbox WHERE idempotency_key GLOB 'message.deliver:*'
                ) < ?`,
              ).run(scopeKey, key, createdAt, createdAt, TRANSPORT_OUTBOX_MAX_ROWS).changes === 1;
          const find = outbox.prepare<[ScopeKey, string], {
            rowid: number; status: string; message_id: string | null; atom_id: string | null;
            updated_at: number; created_at: number; reply_snapshot: string | null;
          }>('SELECT rowid, status, message_id, atom_id, updated_at, created_at, reply_snapshot FROM effect_outbox WHERE scope_key = ? AND idempotency_key = ?');
          const row = find.get(scopeKey, key);
          if (!row) return failure(!options.platform ? 'platform unavailable' : 'effect_outbox_full');

          const markUnknown = () => outbox.prepare(
            `UPDATE effect_outbox SET status = 'delivery_unknown', updated_at = ?
             WHERE rowid = ? AND scope_key = ? AND idempotency_key = ? AND status = 'sending'`,
          ).run(now(), row.rowid, scopeKey, key);
          let receipt: DeliveryReceipt;
          if (!claimed) {
            if (row.status === 'sending') {
              if (activeRows.has(row.rowid) || createdAt - row.updated_at < OUTBOX_STALE_MS) return failure('effect_in_flight');
              if (markUnknown().changes === 1) return failure('effect_delivery_unknown');
              return failure('effect_in_flight');
            }
            if (row.status !== 'delivered') return failure('effect_delivery_unknown');
            receipt = receiptFromRow(scopeKey, readReplySnapshot(row.reply_snapshot)?.adapterId ?? (reply ? 'outbox' : adapterId ?? 'outbox'), row.message_id);
          } else {
            const platform = options.platform!;
            activeRows.add(row.rowid);
            const onAbort = () => {
              try { markUnknown(); } catch { /* The durable sending row still prevents replay. */ }
            };
            lifetime?.addEventListener('abort', onAbort, { once: true });
            try {
              receipt = await raceWithSignal(platform.deliver({
                scopeKey,
                adapterId,
                threadId,
                replyToMessageId: reply?.replyToMessageId,
                content,
                signal: lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal,
              }), lifetime);
            } catch {
              if (!lifetime?.aborted) markUnknown();
              return failure('effect_delivery_unknown');
            } finally {
              lifetime?.removeEventListener('abort', onAbort);
              activeRows.delete(row.rowid);
            }
            if (lifetime?.aborted) return failure('effect_delivery_unknown');
            if (!receipt.ok) {
              if (receipt.deliveryUnknown) {
                markUnknown();
                return failure('effect_delivery_unknown', receipt);
              }
              const deletion = outbox.prepare(`DELETE FROM effect_outbox
                WHERE rowid = ? AND scope_key = ? AND idempotency_key = ? AND status = 'sending'`)
                .run(row.rowid, scopeKey, key);
              return deletion.changes === 1
                ? failure(receipt.error ?? 'delivery failed', receipt)
                : failure('effect_delivery_unknown', receipt);
            }
            // A confirmed send survives subsequent failures in the ledger transaction.
            try {
              // The platform may choose an adapter when the caller supplies only a scope.
              // Persist its confirmed identity, never the synthetic replay receipt's fallback.
              const settlement = outbox.prepare(`UPDATE effect_outbox SET status = 'delivered', message_id = ?, updated_at = ?,
                reply_snapshot = CASE WHEN reply_snapshot IS NOT NULL AND ? IS NOT NULL
                  THEN json_set(reply_snapshot, '$.adapterId', ?) ELSE reply_snapshot END
                WHERE rowid = ? AND scope_key = ? AND idempotency_key = ? AND status = 'sending'`)
                .run(receipt.messageId ?? null, now(), receipt.adapterId || null, receipt.adapterId || null, row.rowid, scopeKey, key);
              if (settlement.changes !== 1) return failure('effect_delivery_unknown');
            } catch {
              return failure('effect_delivery_unknown');
            }
          }

          if (!reply) return { effect, ok: true, atomIds: [], receipt };
          const write = outbox.transaction((): EffectOutcome => {
            const delivered = find.get(scopeKey, key);
            if (delivered?.rowid !== row.rowid || delivered.status !== 'delivered') return failure('effect_delivery_unknown');
            const snapshot = readReplySnapshot(delivered.reply_snapshot);
            if (!snapshot && delivered.reply_snapshot !== null) return failure('effect_reply_snapshot_unavailable', receipt);
            if (snapshot && (snapshot.scopeKey !== reply.scopeKey || snapshot.personaId !== reply.personaId)) {
              return failure('effect_reply_scope_mismatch', receipt);
            }
            if (delivered.atom_id !== null) {
              const existing = outbox.prepare(`SELECT 1 FROM atoms
                WHERE id = ? AND kind = 'utterance' AND scope_key = ? AND persona_id IS ?`)
                .get(delivered.atom_id, snapshot?.scopeKey ?? reply.scopeKey, snapshot?.personaId ?? reply.personaId ?? null);
              if (!existing) return failure('effect_reply_snapshot_unavailable', receipt);
              return { effect, ok: true, atomIds: [delivered.atom_id], receipt };
            }
            if (!snapshot) return failure('effect_reply_snapshot_unavailable', receipt);
            const hold = snapshot.sourceImpulseIds && replySourceHold(outbox, snapshot.scopeKey, snapshot.personaId, snapshot.sourceImpulseIds);
            const atom = insertUtterance(outbox, {
              scopeKey: snapshot.scopeKey,
              personaId: snapshot.personaId,
              adapterId: snapshot.adapterId,
              content: snapshot.text,
              sessionOnly: snapshot.sessionOnly || options.learning === false,
              meta: {
                source: 'reply.send',
                ...(snapshot.impulseId ? { impulseId: snapshot.impulseId } : {}),
                ...(snapshot.sourceImpulseIds ? { sourceImpulseIds: snapshot.sourceImpulseIds } : {}),
                ...(hold ? { modelUse: hold } : {}),
                ...(delivered.message_id ? { platformMessageId: delivered.message_id } : {}),
                idempotencyKey: key,
              },
              createdAt: delivered.created_at,
            });
            outbox.prepare('UPDATE effect_outbox SET atom_id = ?, updated_at = ? WHERE rowid = ?').run(atom.id, now(), row.rowid);
            ackFollowups(outbox, snapshot.followupAtomIds, now());
            return { effect, ok: true, atomIds: [atom.id], receipt };
          });
          return write.immediate();
        }
        case 'memory.upsert': {
          if (effect.atomKind === 'utterance') {
            const atom = options.db.transaction(() => insertUtterance(options.db, {
              scopeKey: effect.scopeKey,
              personaId: effect.personaId,
              content: effect.content,
              sessionOnly: options.learning === false,
              meta: { source: 'memory.upsert' },
              createdAt,
            }))();
            return { effect, ok: true, atomIds: [atom.id] };
          }
          if (!effect.subjectKey) throw new Error('memory.upsert claim requires subjectKey');
          const atom = memory.appendClaim({
            id: `effect-${randomUUID()}`, scopeKey: effect.scopeKey, visibility: effect.visibility,
            content: effect.content, subjectKey: effect.subjectKey, personaId: effect.personaId,
            anchors: effect.anchors, sourceAtomIds: effect.sourceAtomIds, meta: { source: 'memory.upsert' }, createdAt,
          });
          return { effect, ok: true, atomIds: [atom.id] };
        }
        case 'memory.supersede': {
          const result = memory.supersede({
            scopeKey: effect.scopeKey, visibility: effect.visibility, content: effect.content,
            subjectKey: effect.subjectKey, personaId: effect.personaId, anchors: effect.anchors,
            targetAtomId: effect.targetAtomId, sourceAtomIds: effect.sourceAtomIds, createdAt,
          });
          return { effect, ok: true, atomIds: [result.claim.id] };
        }
        case 'graph.upsert': {
          const endpoint = options.db.prepare(
            'SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?',
          );
          const belongs = (id: string) => endpoint.get(id, effect.scopeKey, effect.visibility, effect.personaId ?? null);
          if (!belongs(effect.srcId) || !belongs(effect.dstId)) {
            throw new Error('link endpoints must share scope, visibility and persona');
          }
          memory.link({
            srcId: effect.srcId, dstId: effect.dstId, relation: effect.relation, scopeKey: effect.scopeKey,
            visibility: effect.visibility, weight: effect.weight, evidence: effect.evidence, createdAt,
          });
          return { effect, ok: true, atomIds: [] };
        }
        case 'persona.bind': {
          if (!options.personas) return { effect, ok: false, atomIds: [], error: 'personas unavailable' };
          options.personas.bindSession(effect.scopeKey, effect.personaId);
          return { effect, ok: true, atomIds: [] };
        }
        case 'followup.schedule': {
          if (effect.sourceAtomId && !options.db.prepare(
            'SELECT 1 FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?',
          ).get(effect.sourceAtomId, effect.scopeKey, effect.visibility, effect.personaId ?? null)) {
            throw new Error('followup source must share scope, visibility and persona');
          }
          const id = `followup-${randomUUID()}`;
          const directive = {
            kind: 'followup',
            dueAt: effect.dueAt,
            reason: effect.reason,
            status: 'pending',
            attempts: 0,
            ...(effect.sourceAtomId ? { sourceAtomId: effect.sourceAtomId } : {}),
          };
          options.db
            .prepare(
              `INSERT INTO atoms
                 (id, kind, scope_key, visibility, content, directive_json, meta, created_at, persona_id)
               VALUES (?, 'directive', ?, ?, ?, ?, '{}', ?, ?)`,
            )
            .run(
              id,
              effect.scopeKey,
              effect.visibility,
              effect.reason,
              JSON.stringify(directive),
              createdAt,
              effect.personaId ?? null,
            );
          return { effect, ok: true, atomIds: [id] };
        }
        default:
          return { effect, ok: false, atomIds: [], error: 'unknown effect' };
      }
    } catch (error) {
      return {
        effect,
        ok: false,
        atomIds: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    async dispatch(effects, context): Promise<readonly EffectOutcome[]> {
      const outcomes: EffectOutcome[] = [];
      for (const effect of effects) outcomes.push(await execute(effect, context?.signal));
      return outcomes;
    },
  };
}
