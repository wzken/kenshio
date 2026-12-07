import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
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
import { applySupersede } from '../ledger/supersede.ts';
import { canonicalJson } from './canonical-json.ts';
import { raceWithSignal } from './timeout.ts';

export interface EffectDispatcherOptions {
  db: Database;
  platform?: Pick<PlatformManager, 'deliver'>;
  personas?: PersonaStore;
  privacy?: PrivacyWall;
  now?: () => number;
  lifetime?: AbortSignal;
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
    createdAt: number;
    id?: string;
    personaId?: string;
  },
): { id: string; seq: number } {
  const id = input.id ?? `effect-${randomUUID()}`;
  const visibility = visibilityFor(input.scopeKey);
  const info = db
    .prepare(
      `INSERT INTO atoms
         (id, kind, scope_key, visibility, content, meta, created_at, persona_id)
       VALUES (?, 'utterance', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.scopeKey, visibility, input.content, JSON.stringify(input.meta), input.createdAt, input.personaId ?? null);
  const seq = Number(info.lastInsertRowid);
  indexAtomFts(db, { seq, content: input.content });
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
  scopeKey: ScopeKey;
  text: string;
  adapterId?: string;
  personaId?: string;
  impulseId?: string;
  followupAtomIds?: readonly string[];
}

function readReplySnapshot(raw: string | null): ReplySnapshot | undefined {
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<ReplySnapshot> | null;
    if (!value || typeof value.scopeKey !== 'string' || !SAFE_SCOPE_KEY_RE.test(value.scopeKey)
      || typeof value.text !== 'string'
      || [value.adapterId, value.personaId, value.impulseId].some((field) => field !== undefined && typeof field !== 'string')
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

function insertClaim(
  db: Database,
  effect: Extract<KernelEffect, { type: 'memory.upsert' }>,
  createdAt: number,
): { id: string; seq: number } {
  const id = `effect-${randomUUID()}`;
  const anchors = (effect.anchors ?? [])
    .map((anchor) => anchor.trim().toLowerCase())
    .filter(Boolean)
    .join(' ');
  const info = db
    .prepare(
      `INSERT INTO atoms
         (id, kind, scope_key, visibility, content, subject_key, anchors, meta, created_at, persona_id)
       VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      effect.scopeKey,
      effect.visibility,
      effect.content,
      effect.subjectKey!,
      anchors,
      JSON.stringify({ source: 'memory.upsert' }),
      createdAt,
      effect.personaId ?? null,
    );
  const seq = Number(info.lastInsertRowid);
  indexAtomFts(db, { seq, content: effect.content });
  return { id, seq };
}

function linkSources(
  db: Database,
  srcId: string,
  sourceAtomIds: readonly string[] | undefined,
  scopeKey: ScopeKey,
  visibility: Visibility,
  createdAt: number,
  personaId?: string,
): void {
  for (const sourceId of sourceAtomIds ?? []) {
    if (sourceId === srcId) continue;
    const exists = db.prepare('SELECT 1 AS hit FROM atoms WHERE id = ? AND scope_key = ? AND visibility = ? AND persona_id IS ?')
      .get(sourceId, scopeKey, visibility, personaId ?? null);
    if (!exists) continue;
    db.prepare(
      `INSERT OR IGNORE INTO links (src_id, dst_id, relation, scope_key, visibility, meta, created_at)
       VALUES (?, ?, 'DERIVED_FROM', ?, ?, '{}', ?)`,
    ).run(srcId, sourceId, scopeKey, visibility, createdAt);
  }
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
            scopeKey: reply.scopeKey,
            text: textOf(content),
            adapterId,
            personaId: reply.personaId,
            impulseId: reply.impulseId,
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
              const settlement = outbox.prepare(`UPDATE effect_outbox SET status = 'delivered', message_id = ?, updated_at = ?
                WHERE rowid = ? AND scope_key = ? AND idempotency_key = ? AND status = 'sending'`)
                .run(receipt.messageId ?? null, now(), row.rowid, scopeKey, key);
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
            const atom = insertUtterance(outbox, {
              scopeKey: snapshot.scopeKey,
              personaId: snapshot.personaId,
              content: snapshot.text,
              meta: {
                source: 'reply.send',
                ...(snapshot.impulseId ? { impulseId: snapshot.impulseId } : {}),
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
          const write = options.db.transaction(() => {
            if (effect.atomKind === 'utterance') {
              return insertUtterance(options.db, {
                scopeKey: effect.scopeKey,
                personaId: effect.personaId,
                content: effect.content,
                meta: { source: 'memory.upsert' },
                createdAt,
              });
            }
            if (!effect.subjectKey) throw new Error('memory.upsert claim requires subjectKey');
            const atom = insertClaim(options.db, effect, createdAt);
            linkSources(
              options.db,
              atom.id,
              effect.sourceAtomIds,
              effect.scopeKey,
              effect.visibility,
              createdAt,
              effect.personaId,
            );
            return atom;
          });
          const atom = write();
          return { effect, ok: true, atomIds: [atom.id] };
        }
        case 'memory.supersede': {
          // 新 claim 的 FTS 已由 applySupersede 在自身事务内写入；
          // DERIVED_FROM 边与更替在同一事务里落盘，避免"有 claim 无来源边"。
          const write = options.db.transaction(() => {
            const result = applySupersede(options.db, {
              scopeKey: effect.scopeKey,
              visibility: effect.visibility,
              content: effect.content,
              subjectKey: effect.subjectKey,
              personaId: effect.personaId,
              ...(effect.anchors ? { anchors: effect.anchors } : {}),
              ...(effect.targetAtomId ? { targetAtomId: effect.targetAtomId } : {}),
              ...(effect.sourceAtomIds ? { sourceAtomIds: effect.sourceAtomIds } : {}),
              createdAt,
            });
            return result;
          });
          const result = write();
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
          options.db
            .prepare(
              `INSERT OR IGNORE INTO links
                 (src_id, dst_id, relation, scope_key, visibility, weight, evidence, meta, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
            )
            .run(
              effect.srcId,
              effect.dstId,
              effect.relation,
              effect.scopeKey,
              effect.visibility,
              effect.weight ?? 1,
              effect.evidence ?? null,
              createdAt,
            );
          return { effect, ok: true, atomIds: [] };
        }
        case 'persona.bind': {
          if (!options.personas) return { effect, ok: false, atomIds: [], error: 'personas unavailable' };
          options.personas.bindSession(effect.sessionId, effect.personaId);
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
