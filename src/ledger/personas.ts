import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ApprovalOutcome,
  ChatMessage,
  PersonaCreateInput,
  PersonaEvolutionInput,
  PersonaEvolutionRecord,
  PersonaPatch,
  PersonaRecord,
  PersonaStore,
} from '../contracts.ts';

/**
 * 人格仓库：正文、会话绑定与 IRIS_EVOLUTION 受控演化统一落 SQLite。
 *
 * - 更新使用 `revision` 乐观锁，冲突整笔回滚；
 * - 演化裁决只认 `allowed-once`；其余结果落盘但不改正文（fail-closed）；
 * - 同一条演化记录只允许裁决一次（`allowed-once` 不是可复用令牌）；
 * - 任何一步失败（如 baseRevision 过期）都必须回滚到裁决前状态。
 */

interface PersonaRow {
  id: string;
  name: string;
  body: string;
  begin_dialogs: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface EvolutionRow {
  id: string;
  persona_id: string;
  block: 'IRIS_EVOLUTION';
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  proposed_body: string;
  rationale: string | null;
  base_revision: number;
  approval_action: ApprovalOutcome | null;
  created_at: number;
  decided_at: number | null;
}

const CHAT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function parseBeginDialogs(raw: string): ChatMessage[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const dialogs: ChatMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { role?: unknown; content?: unknown };
      if (typeof record.role !== 'string' || !CHAT_ROLES.has(record.role)) continue;
      if (typeof record.content !== 'string') continue;
      dialogs.push({ role: record.role as ChatMessage['role'], content: record.content });
    }
    return dialogs;
  } catch {
    return [];
  }
}

function toPersonaRecord(row: PersonaRow): PersonaRecord {
  return {
    id: row.id,
    name: row.name,
    body: row.body,
    beginDialogs: parseBeginDialogs(row.begin_dialogs),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toEvolutionRecord(row: EvolutionRow): PersonaEvolutionRecord {
  return {
    id: row.id,
    personaId: row.persona_id,
    block: 'IRIS_EVOLUTION',
    status: row.status,
    proposedBody: row.proposed_body,
    ...(row.rationale ? { rationale: row.rationale } : {}),
    baseRevision: row.base_revision,
    ...(row.approval_action ? { approvalAction: row.approval_action } : {}),
    ...(row.rationale?.includes('审批备注：') ? { decisionNote: row.rationale.split('审批备注：').pop()!.trim() } : {}),
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
  };
}

export function createPersonaStore(db: Database): PersonaStore {
  function getRow(id: string): PersonaRow | undefined {
    return db.prepare('SELECT * FROM personas WHERE id = ?').get(id) as PersonaRow | undefined;
  }

  function getEvolutionRow(id: string): EvolutionRow | undefined {
    return db.prepare('SELECT * FROM persona_evolutions WHERE id = ?').get(id) as
      | EvolutionRow
      | undefined;
  }

  function requirePersona(id: string): PersonaRow {
    const row = getRow(id);
    if (!row) throw new Error(`persona not found: ${id}`);
    return row;
  }

  const store: PersonaStore = {
    create(input: PersonaCreateInput): PersonaRecord {
      const id = String(input.id ?? '').trim();
      const name = String(input.name ?? '').trim();
      const body = String(input.body ?? '');
      if (!id || !name || !body.trim()) throw new Error('persona requires id/name/body');
      const now = Date.now();
      db.prepare(
        `INSERT INTO personas (id, name, body, begin_dialogs, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      ).run(id, name, body, JSON.stringify(input.beginDialogs ?? []), now, now);
      return toPersonaRecord(requirePersona(id));
    },

    get(id: string): PersonaRecord | undefined {
      const row = getRow(id);
      return row ? toPersonaRecord(row) : undefined;
    },

    list(): PersonaRecord[] {
      const rows = db
        .prepare('SELECT * FROM personas ORDER BY created_at ASC, id ASC')
        .all() as PersonaRow[];
      return rows.map(toPersonaRecord);
    },

    update(id: string, patch: PersonaPatch, options?: { expectedRevision?: number }): PersonaRecord {
      const run = db.transaction((): PersonaRecord => {
        const current = requirePersona(id);
        if (
          options?.expectedRevision !== undefined &&
          options.expectedRevision !== current.revision
        ) {
          throw new Error(
            `persona revision conflict: expected ${options.expectedRevision}, current ${current.revision}`,
          );
        }
        const name = patch.name ?? current.name;
        const body = patch.body ?? current.body;
        if (!name.trim() || !body.trim()) throw new Error('persona requires name/body');
        const beginDialogs =
          patch.beginDialogs === undefined
            ? current.begin_dialogs
            : JSON.stringify(patch.beginDialogs);
        const now = Date.now();
        db.prepare(
          `UPDATE personas SET name = ?, body = ?, begin_dialogs = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        ).run(name, body, beginDialogs, current.revision + 1, now, id);
        return toPersonaRecord(requirePersona(id));
      });
      return run();
    },

    bindSession(sessionId: string, personaId: string): void {
      const session = String(sessionId ?? '').trim();
      if (!session) throw new Error('sessionId must not be empty');
      const run = db.transaction(() => {
        requirePersona(personaId);
        db.prepare(
          `INSERT INTO persona_sessions (session_id, persona_id, bound_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             persona_id = excluded.persona_id,
             bound_at = excluded.bound_at`,
        ).run(session, personaId, Date.now());
      });
      run();
    },

    personaForSession(sessionId: string): PersonaRecord | undefined {
      const row = db
        .prepare(
          `SELECT personas.* FROM persona_sessions
           JOIN personas ON personas.id = persona_sessions.persona_id
           WHERE persona_sessions.session_id = ?`,
        )
        .get(sessionId) as PersonaRow | undefined;
      return row ? toPersonaRecord(row) : undefined;
    },

    proposeEvolution(input: PersonaEvolutionInput): PersonaEvolutionRecord {
      const run = db.transaction((): PersonaEvolutionRecord => {
        const persona = requirePersona(input.personaId);
        const proposedBody = String(input.proposedBody ?? '');
        if (!proposedBody.trim()) throw new Error('evolution requires proposedBody');
        const id = `evo-${randomUUID()}`;
        const baseRevision = input.baseRevision ?? persona.revision;
        db.prepare(
          `INSERT INTO persona_evolutions
             (id, persona_id, block, status, proposed_body, rationale, base_revision, created_at)
           VALUES (?, ?, 'IRIS_EVOLUTION', 'pending', ?, ?, ?, ?)`,
        ).run(id, persona.id, proposedBody, input.rationale ?? null, baseRevision, Date.now());
        const row = getEvolutionRow(id);
        if (!row) throw new Error('failed to write persona evolution');
        return toEvolutionRecord(row);
      });
      return run();
    },

    listEvolutions(
      personaId?: string,
      status?: PersonaEvolutionRecord['status'],
    ): PersonaEvolutionRecord[] {
      const conditions: string[] = [];
      const params: string[] = [];
      if (personaId) {
        conditions.push('persona_id = ?');
        params.push(personaId);
      }
      if (status) {
        conditions.push('status = ?');
        params.push(status);
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM persona_evolutions ${where} ORDER BY created_at DESC, id DESC`)
        .all(...params) as EvolutionRow[];
      return rows.map(toEvolutionRecord);
    },

    decideEvolution(evolutionId: string, outcome: ApprovalOutcome, note?: string): PersonaEvolutionRecord {
      const run = db.transaction((): PersonaEvolutionRecord => {
        const evolution = getEvolutionRow(evolutionId);
        if (!evolution) throw new Error(`persona evolution not found: ${evolutionId}`);
        if (evolution.status !== 'pending') {
          throw new Error(`persona evolution already decided: ${evolutionId}`);
        }

        const status: EvolutionRow['status'] =
          outcome === 'allowed-once' ? 'approved' : outcome === 'rejected' ? 'rejected' : 'cancelled';
        const now = Date.now();

        if (status === 'approved') {
          const persona = requirePersona(evolution.persona_id);
          if (persona.revision !== evolution.base_revision) {
            throw new Error(
              `persona revision conflict: base ${evolution.base_revision}, current ${persona.revision}`,
            );
          }
          db.prepare('UPDATE personas SET body = ?, revision = ?, updated_at = ? WHERE id = ?').run(
            evolution.proposed_body,
            persona.revision + 1,
            now,
            persona.id,
          );
        }

        const decisionNote = String(note ?? '').trim().slice(0, 500);
        const rationale = decisionNote
          ? [evolution.rationale, `审批备注：${decisionNote}`].filter(Boolean).join('\n')
          : evolution.rationale;
        db.prepare(
          'UPDATE persona_evolutions SET status = ?, approval_action = ?, rationale = ?, decided_at = ? WHERE id = ?',
        ).run(status, outcome, rationale, now, evolutionId);

        const updated = getEvolutionRow(evolutionId);
        if (!updated) throw new Error('failed to read persona evolution');
        return toEvolutionRecord(updated);
      });
      return run();
    },
  };

  return store;
}
