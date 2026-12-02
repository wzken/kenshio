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
import { applySupersede } from '../ledger/supersede.ts';

export interface EffectDispatcherOptions {
  db: Database;
  platform?: Pick<PlatformManager, 'deliver'>;
  personas?: PersonaStore;
  privacy?: PrivacyWall;
  now?: () => number;
}

function visibilityFor(scopeKey: ScopeKey): Visibility {
  return scopeKey.includes(':group:') ? 'group_shared' : 'private';
}

function textOf(content: OutboundMessage): string {
  if (content.text && content.text.trim()) return content.text;
  if (content.segments?.length) return content.segments.join('');
  if (content.forwardNodes?.length) return content.forwardNodes.map((node) => node.text ?? '').join('\n');
  if (content.images?.length) return '[图片]';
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
  },
): { id: string; seq: number } {
  const id = input.id ?? `effect-${randomUUID()}`;
  const visibility = visibilityFor(input.scopeKey);
  const info = db
    .prepare(
      `INSERT INTO atoms
         (id, kind, scope_key, visibility, content, meta, created_at)
       VALUES (?, 'utterance', ?, ?, ?, ?, ?)`,
    )
    .run(id, input.scopeKey, visibility, input.content, JSON.stringify(input.meta), input.createdAt);
  const seq = Number(info.lastInsertRowid);
  indexAtomFts(db, { seq, content: input.content });
  return { id, seq };
}

const OUTBOX_STALE_MS = 120_000;

/** 同一条 effect 在重试时必须得到同一个键：impulseId + 正文指纹（投递前即可确定）。 */
function idempotencyKeyOf(effect: Extract<KernelEffect, { type: 'reply.send' }>): string {
  if (effect.idempotencyKey) return effect.idempotencyKey.slice(0, 200);
  const digest = createHash('sha256')
    .update(`${effect.scopeKey}\u0000${textOf(effect.content)}`)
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
         (id, kind, scope_key, visibility, content, subject_key, anchors, meta, created_at)
       VALUES (?, 'claim', ?, ?, ?, ?, ?, ?, ?)`,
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
): void {
  for (const sourceId of sourceAtomIds ?? []) {
    if (sourceId === srcId) continue;
    const exists = db.prepare('SELECT 1 AS hit FROM atoms WHERE id = ?').get(sourceId);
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

  async function execute(effect: KernelEffect): Promise<EffectOutcome> {
    const createdAt = now();
    try {
      switch (effect.type) {
        case 'reply.send': {
          if (!options.platform) {
            return { effect, ok: false, atomIds: [], error: 'platform unavailable' };
          }
          const scopeKey = effect.scopeKey;
          const key = idempotencyKeyOf(effect);
          const outbox = options.db;
          const claimed = outbox
            .prepare(
              `INSERT OR IGNORE INTO effect_outbox
                 (scope_key, idempotency_key, status, created_at, updated_at)
               VALUES (?, ?, 'sending', ?, ?)`,
            )
            .run(scopeKey, key, createdAt, createdAt);
          let row = outbox
            .prepare(
              'SELECT status, message_id, atom_id, updated_at FROM effect_outbox WHERE scope_key = ? AND idempotency_key = ?',
            )
            .get(scopeKey, key) as
            | { status: string; message_id: string | null; atom_id: string | null; updated_at: number }
            | undefined;
          if (!row) return { effect, ok: false, atomIds: [], error: 'effect outbox unavailable' };

          let receipt: DeliveryReceipt | undefined;
          if (row.status !== 'delivered') {
            // 另一个在途投递（未超 stale 窗口）→ 让调用方稍后重试，绝不并发重投。
            const stale = createdAt - Number(row.updated_at) >= OUTBOX_STALE_MS;
            if (claimed.changes === 0 && !stale) {
              return { effect, ok: false, atomIds: [], error: 'effect_in_flight' };
            }
            outbox
              .prepare(
                "UPDATE effect_outbox SET status = 'sending', updated_at = ? WHERE scope_key = ? AND idempotency_key = ?",
              )
              .run(createdAt, scopeKey, key);
            receipt = await options.platform.deliver({ scopeKey, content: effect.content });
            if (!receipt.ok) {
              // 投递失败：释放 outbox 认领（删除行），让下一次重试可以重新投递；
              // 保留 sending 会让"投递失败"被误判成"在途"，重试永远拿不到锁。
              outbox
                .prepare('DELETE FROM effect_outbox WHERE scope_key = ? AND idempotency_key = ?')
                .run(scopeKey, key);
              return { effect, ok: false, atomIds: [], receipt, error: receipt.error ?? 'delivery failed' };
            }
            // 关键顺序：先记录"已投递"，再做落库事务。落库失败时重试只会补写，不会二次发送。
            outbox
              .prepare(
                "UPDATE effect_outbox SET status = 'delivered', message_id = ?, updated_at = ? WHERE scope_key = ? AND idempotency_key = ?",
              )
              .run(receipt.messageId ?? null, createdAt, scopeKey, key);
            row = { ...row, status: 'delivered', message_id: receipt.messageId ?? null };
          } else {
            receipt = receiptFromRow(scopeKey, 'outbox', row.message_id);
          }

          const text = textOf(effect.content);
          const messageId = receipt?.messageId ?? row.message_id ?? undefined;
          if (row.atom_id) {
            const existing = outbox.prepare('SELECT 1 AS hit FROM atoms WHERE id = ?').get(row.atom_id);
            if (existing) {
              ackFollowups(outbox, effect.followupAtomIds, createdAt);
              return { effect, ok: true, atomIds: [row.atom_id], receipt: receipt! };
            }
          }
          const write = outbox.transaction(() => {
            const atom = insertUtterance(outbox, {
              scopeKey,
              content: text,
              meta: {
                source: 'reply.send',
                ...(effect.impulseId ? { impulseId: effect.impulseId } : {}),
                ...(messageId ? { platformMessageId: messageId } : {}),
                idempotencyKey: key,
              },
              createdAt,
            });
            outbox
              .prepare(
                'UPDATE effect_outbox SET atom_id = ?, updated_at = ? WHERE scope_key = ? AND idempotency_key = ?',
              )
              .run(atom.id, createdAt, scopeKey, key);
            ackFollowups(outbox, effect.followupAtomIds, createdAt);
            return atom;
          });
          const atom = write();
          return { effect, ok: true, atomIds: [atom.id], receipt: receipt! };
        }
        case 'memory.upsert': {
          const write = options.db.transaction(() => {
            if (effect.atomKind === 'utterance') {
              return insertUtterance(options.db, {
                scopeKey: effect.scopeKey,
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
              ...(effect.anchors ? { anchors: effect.anchors } : {}),
              ...(effect.targetAtomId ? { targetAtomId: effect.targetAtomId } : {}),
              ...(effect.sourceAtomIds ? { sourceAtomIds: effect.sourceAtomIds } : {}),
              createdAt,
            });
            linkSources(
              options.db,
              result.claim.id,
              effect.sourceAtomIds,
              effect.scopeKey,
              effect.visibility,
              createdAt,
            );
            return result;
          });
          const result = write();
          return { effect, ok: true, atomIds: [result.claim.id] };
        }
        case 'graph.upsert': {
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
                 (id, kind, scope_key, visibility, content, directive_json, meta, created_at)
               VALUES (?, 'directive', ?, ?, ?, ?, '{}', ?)`,
            )
            .run(
              id,
              effect.scopeKey,
              effect.visibility,
              effect.reason,
              JSON.stringify(directive),
              createdAt,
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
    async dispatch(effects: readonly KernelEffect[]): Promise<readonly EffectOutcome[]> {
      const outcomes: EffectOutcome[] = [];
      for (const effect of effects) outcomes.push(await execute(effect));
      return outcomes;
    },
  };
}
