import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type {
  ApprovalOutcome,
  ChatMessage,
  AtomRecord,
  CognitiveLedger,
  CoreBlock,
  PersonaCreateInput,
  PersonaEvolutionInput,
  PersonaEvolutionRecord,
  PersonaPatch,
  PersonaPreferences,
  PersonaRecord,
  PersonaStore,
  PersonaToolMode,
  PersonaMemoryMode,
  ScopeKey,
} from '../contracts.ts';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import { extractClaimAnchors } from './supersede.ts';
import { createCognitiveLedger } from './service.ts';
import { SAFE_SCOPE_KEY_RE } from './scope-key.ts';

const BOT_BINDING = /^bot:(?:web|(?:qq|telegram)(?:-[a-z][a-z0-9_]{0,23})?)$/;
export function isPersonaBindingKey(value: unknown): value is string {
  return typeof value === 'string' && (SAFE_SCOPE_KEY_RE.test(value) || BOT_BINDING.test(value));
}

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
  is_default: 0 | 1;
  body: string;
  memory_mode: PersonaMemoryMode;
  begin_dialogs: string;
  tool_mode: PersonaToolMode;
  selected_tools: string;
  error_reply: string;
  preferences_json: string;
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
const PERSONA_TOOL_MODES = new Set<PersonaToolMode>(['all', 'selected', 'none']);
const UNSAFE_SELF_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const SELF_PRIVATE_DATA = /(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|\b(?:\+?86[- ]?)?1[3-9]\d{9}\b|(?:QQ|ＱＱ|微信|微\s*信|手机号|身份证|账号|帳號|密码|密碼|口令|住址|家庭地址|私聊秘密|私聊隐私|用户姓名|真实姓名|真實姓名)\s*(?:号|號|码|碼|为|為|是|[:：])\s*\S+|\b\d{5,}\b)/iu;

/** 所有自我记忆写入共用此边界，避免通用账本入口绕过管理接口校验。 */
export function validatePersonaSelfMemoryContent(value: unknown): string {
  if (typeof value !== 'string' || UNSAFE_SELF_TEXT.test(value)) {
    throw new TypeError('persona self memory content contains invalid control characters');
  }
  const content = value.trim();
  if (!content) throw new TypeError('persona self memory content must not be empty');
  if ([...content].length > 500) throw new RangeError('persona self memory content must be at most 500 characters');
  if (SELF_PRIVATE_DATA.test(content)) throw new TypeError('persona self memory must not contain personal identifiers or private facts');
  return content;
}

function normalizeMemoryMode(value: unknown): PersonaMemoryMode {
  if (value === 'shared' || value === 'persona') return value;
  throw new TypeError('persona memoryMode must be shared/persona');
}

function selfScope(id: string): ScopeKey {
  const scope = `persona:${id}` as const;
  if (!PERSONA_SELF_SCOPE_RE.test(scope)) throw new TypeError('invalid persona self memory id');
  return scope;
}

function selfMemoryLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError('persona self memory limit must be an integer from 1 to 500');
  }
  return limit;
}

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

function normalizeToolMode(value: unknown): PersonaToolMode {
  if (typeof value === 'string' && PERSONA_TOOL_MODES.has(value as PersonaToolMode)) {
    return value as PersonaToolMode;
  }
  throw new Error('persona toolMode must be all/selected/none');
}

function normalizeSelectedTools(values: readonly string[] | undefined): string[] {
  const names = new Set<string>();
  for (const value of values ?? []) {
    const name = String(value).trim();
    if (name) names.add(name);
  }
  return [...names];
}

function parseSelectedTools(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeSelectedTools(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return [];
  }
}

export function normalizePersonaPreferences(value: unknown): PersonaPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('人格偏好必须为对象');
  const out: PersonaPreferences = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'modelUid' || key === 'fallbackUid' || key === 'voiceProfileId') {
      if (typeof item !== 'string' || !item.trim() || item.length > 512 || /[\p{Cc}]/u.test(item)) throw new TypeError('模型或音色标识无效');
      out[key] = item.trim();
    } else if (key === 'knowledgeBaseIds') {
      if (!Array.isArray(item) || item.length > 256 || !item.every(id => Number.isSafeInteger(id) && id > 0)) throw new TypeError('知识库选择无效');
      out.knowledgeBaseIds = [...new Set<number>(item)];
    } else if (key === 'memeTags') {
      if (!Array.isArray(item) || item.length > 32 || !item.every(tag => typeof tag === 'string' && tag.trim() && tag.length <= 64)) throw new TypeError('表情标签无效');
      out.memeTags = [...new Set(item.map((tag: string) => tag.trim()))];
    } else if (key === 'proactive' && (item === 'off' || item === 'inherit')) out.proactive = item;
    else throw new TypeError('未知的人格偏好或非法取值');
  }
  if (out.fallbackUid && (!out.modelUid || out.fallbackUid === out.modelUid)) throw new TypeError('请选择不同的主力模型和备用模型');
  return out;
}

function toPersonaRecord(row: PersonaRow): PersonaRecord {
  const preferences = normalizePersonaPreferences(JSON.parse(row.preferences_json));
  return {
    ...(Object.keys(preferences).length ? { preferences } : {}),
    id: row.id,
    name: row.name,
    isDefault: row.is_default === 1,
    body: row.body,
    memoryMode: normalizeMemoryMode(row.memory_mode),
    beginDialogs: parseBeginDialogs(row.begin_dialogs),
    toolMode: normalizeToolMode(row.tool_mode),
    selectedTools: parseSelectedTools(row.selected_tools),
    errorReply: row.error_reply,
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

export type PersonaDeleteResult =
  | { ok: true; id: string; affectedSessions: number; deletedEvolutions: number }
  | { ok: false; code: 'invalid_id' | 'not_found' | 'default_persona' | 'last_persona' | 'bound_sessions' | 'memory_locked'; error: string; affectedSessions: number };

export interface DeletablePersonaStore extends PersonaStore {
  delete(id: string, options?: { force?: boolean }): PersonaDeleteResult;
}

export function createPersonaStore(db: Database, mode: import('./service.ts').LearningPolicy = () => 'full'): DeletablePersonaStore {
  const writable = () => mode() === 'full';
  function requireWritable() {
    if (!writable()) throw new Error('长期记忆写入已关闭');
  }
  let memoryLedger: CognitiveLedger | undefined;
  const ledger = (): CognitiveLedger => memoryLedger ??= createCognitiveLedger(db, mode);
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

  const store: DeletablePersonaStore = {
    create(input: PersonaCreateInput): PersonaRecord {
      const id = String(input.id ?? '').trim();
      const name = String(input.name ?? '').trim();
      const body = String(input.body ?? '');
      if (!id || !name || !body.trim()) throw new Error('persona requires id/name/body');
      const toolMode = normalizeToolMode(input.toolMode ?? 'all');
      const memoryMode = normalizeMemoryMode(input.memoryMode === undefined ? 'shared' : input.memoryMode);
      const selectedTools = normalizeSelectedTools(input.selectedTools);
      const errorReply = String(input.errorReply ?? '').trim();
      const now = Date.now();
      db.prepare(
        `INSERT INTO personas
           (id, name, body, begin_dialogs, tool_mode, selected_tools, error_reply, memory_mode, preferences_json, revision, created_at, updated_at, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NOT EXISTS (SELECT 1 FROM personas WHERE is_default = 1))`,
      ).run(
        id,
        name,
        body,
        JSON.stringify(input.beginDialogs ?? []),
        toolMode,
        JSON.stringify(selectedTools),
        errorReply,
        memoryMode,
        JSON.stringify(normalizePersonaPreferences(input.preferences ?? {})),
        now,
        now,
      );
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

    getDefault(): PersonaRecord | undefined {
      const row = db.prepare<[], PersonaRow>('SELECT * FROM personas WHERE is_default = 1').get();
      return row ? toPersonaRecord(row) : undefined;
    },

    setDefault(id: string): PersonaRecord {
      return db.transaction(() => {
        const target = requirePersona(id);
        if (target.is_default === 1) return toPersonaRecord(target);
        db.prepare('UPDATE personas SET is_default = 0 WHERE is_default = 1').run();
        db.prepare('UPDATE personas SET is_default = 1 WHERE id = ?').run(id);
        return toPersonaRecord(requirePersona(id));
      }).immediate();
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
        const toolMode =
          patch.toolMode === undefined ? normalizeToolMode(current.tool_mode) : normalizeToolMode(patch.toolMode);
        const memoryMode = normalizeMemoryMode(patch.memoryMode === undefined ? current.memory_mode : patch.memoryMode);
        const selectedTools = JSON.stringify(
          patch.selectedTools === undefined
            ? parseSelectedTools(current.selected_tools)
            : normalizeSelectedTools(patch.selectedTools),
        );
        const errorReply =
          patch.errorReply === undefined ? current.error_reply : String(patch.errorReply).trim();
        const now = Date.now();
        db.prepare(
          `UPDATE personas
           SET name = ?, body = ?, begin_dialogs = ?, tool_mode = ?, selected_tools = ?, error_reply = ?, memory_mode = ?,
               preferences_json = ?, revision = ?, updated_at = ?
            WHERE id = ?`,
        ).run(name, body, beginDialogs, toolMode, selectedTools, errorReply, memoryMode,
          patch.preferences === undefined ? current.preferences_json : JSON.stringify(normalizePersonaPreferences(patch.preferences)),
          current.revision + 1, now, id);
        return toPersonaRecord(requirePersona(id));
      });
      return run();
    },

    listSelfMemories(id: string, limit?: number): AtomRecord[] {
      const scope = selfScope(id);
      const count = selfMemoryLimit(limit);
      if (!getRow(id)) return [];
      const rows = db.prepare(`
        SELECT id FROM atoms AS a
        WHERE scope_key = ? AND persona_id = ? AND kind = 'claim' AND visibility = 'public'
          AND is_active = 1 AND (expires_at IS NULL OR expires_at > ?) AND NOT EXISTS (
            SELECT 1 FROM links WHERE relation = 'SUPERSEDES' AND dst_id = a.id
          )
        ORDER BY seq DESC LIMIT ?
      `).all(scope, id, Date.now(), count) as Array<{ id: string }>;
      return rows.map((row) => ledger().getAtom(row.id)).filter((atom): atom is AtomRecord => atom !== undefined);
    },

    addSelfMemory(id: string, input: { content: string; subjectKey?: string; origin?: 'tool_memory_save' }): AtomRecord {
      requireWritable();
      const scope = selfScope(id);
      const content = validatePersonaSelfMemoryContent(input.content);
      const subjectKey = input.subjectKey === undefined ? `self:${randomUUID()}` : input.subjectKey;
      if (typeof subjectKey !== 'string' || !subjectKey.trim() || UNSAFE_SELF_TEXT.test(subjectKey)) {
        throw new TypeError('persona self memory subjectKey must be nonempty text without control characters');
      }
      if ([...subjectKey.trim()].length > 128) throw new RangeError('persona self memory subjectKey must be at most 128 characters');
      return db.transaction(() => {
        requirePersona(id);
        return ledger().appendClaim({
          scopeKey: scope,
          visibility: 'public',
          personaId: id,
          content,
          subjectKey: subjectKey.trim(),
          anchors: extractClaimAnchors(content),
          meta: { personaSelfMemory: true, ...(input.origin ? { origin: input.origin } : {}) },
        });
      })();
    },

    deleteSelfMemory(id: string, atomId: string): boolean {
      requireWritable();
      const scope = selfScope(id);
      return db.transaction(() => {
        requirePersona(id);
        const atom = ledger().getAtom(atomId);
        if (!atom || !atom.isActive || atom.kind !== 'claim' || atom.scopeKey !== scope || atom.personaId !== id || atom.visibility !== 'public') return false;
        ledger().forgetClaim({ atomId, scopeKey: scope, personaId: id, reason: 'persona self memory removed' });
        return true;
      })();
    },

    listSelfCoreBlocks(id: string, limit?: number): CoreBlock[] {
      const scope = selfScope(id);
      const count = selfMemoryLimit(limit);
      if (!getRow(id)) return [];
      return ledger().coreBlocks.list(scope, id)
        .filter((block) => block.visibility === 'public')
        .sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key))
        .slice(0, count);
    },

    delete(id: string, options?: { force?: boolean }): PersonaDeleteResult {
      const personaId = String(id ?? '').trim();
      if (!personaId) return { ok: false, code: 'invalid_id', error: '缺少人格 ID。', affectedSessions: 0 };
      return db.transaction((): PersonaDeleteResult => {
        const persona = getRow(personaId);
        if (!persona) {
          return { ok: false, code: 'not_found', error: `人格 ${personaId} 不存在。`, affectedSessions: 0 };
        }
        const sessions = db.prepare('SELECT session_id FROM persona_sessions WHERE persona_id = ?')
          .all(personaId) as Array<{ session_id: string }>;
        const affectedSessions = sessions.length;
        if (persona.is_default === 1) {
          return { ok: false, code: 'default_persona', error: '不能删除当前默认角色，请先将其他角色设为默认。', affectedSessions };
        }
        const count = db.prepare('SELECT COUNT(*) AS total FROM personas').get() as { total: number };
        if (count.total <= 1) {
          return { ok: false, code: 'last_persona', error: '只剩最后一个人格，不能删除；必须保留一个默认人格。', affectedSessions };
        }
        if (affectedSessions > 0 && options?.force !== true) {
          return { ok: false, code: 'bound_sessions', error: `该人格仍绑定 ${affectedSessions} 个会话；请明确使用 force=1 解绑后删除。`, affectedSessions };
        }
        const selfMemories = db.prepare(`
          SELECT id FROM atoms
          WHERE scope_key = ? AND persona_id = ? AND kind = 'claim' AND is_active = 1
        `).all(`persona:${personaId}`, personaId) as Array<{ id: string }>;
        let deletedEvolutions = 0;
        if (!writable()) {
          if (selfMemories.length || db.prepare('SELECT 1 FROM core_blocks WHERE scope_key = ? LIMIT 1').get(`persona:${personaId}`)
            || db.prepare('SELECT 1 FROM persona_evolutions WHERE persona_id = ? LIMIT 1').get(personaId)) {
            return { ok: false, code: 'memory_locked', error: '此人格有关联记忆或演化记录，请在长期记忆可写时删除。', affectedSessions };
          }
        } else {
          for (const memory of selfMemories) {
            ledger().forgetClaim({ atomId: memory.id, scopeKey: `persona:${personaId}`, personaId, reason: 'persona deleted' });
          }
          db.prepare('DELETE FROM core_blocks WHERE scope_key = ?').run(`persona:${personaId}`);
          deletedEvolutions = db.prepare('DELETE FROM persona_evolutions WHERE persona_id = ?').run(personaId).changes;
        }
        db.prepare('DELETE FROM persona_sessions WHERE persona_id = ?').run(personaId);
        db.prepare('DELETE FROM personas WHERE id = ?').run(personaId);
        return { ok: true, id: personaId, affectedSessions, deletedEvolutions };
      }).immediate();
    },

    bindSession(scopeKey: string, personaId: string): void {
      if (!isPersonaBindingKey(scopeKey)) throw new TypeError('invalid persona binding scopeKey');
      const run = db.transaction(() => {
        requirePersona(personaId);
        db.prepare(
          `INSERT INTO persona_sessions (session_id, persona_id, bound_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             persona_id = excluded.persona_id,
             bound_at = excluded.bound_at`,
        ).run(scopeKey, personaId, Date.now());
      });
      run();
    },

    unbindSession(scopeKey: string, expectedPersonaId: string): boolean {
      if (!isPersonaBindingKey(scopeKey)) return false;
      return db.prepare('DELETE FROM persona_sessions WHERE session_id = ? AND persona_id = ?')
        .run(scopeKey, expectedPersonaId).changes === 1;
    },

    listBindings(): Array<{ scopeKey: string; personaId: string; boundAt: number }> {
      return db.prepare<[], { scopeKey: string; personaId: string; boundAt: number }>(`
        SELECT session_id AS scopeKey, persona_id AS personaId, bound_at AS boundAt
        FROM persona_sessions ORDER BY bound_at DESC, session_id ASC
      `).all().filter(binding => isPersonaBindingKey(binding.scopeKey));
    },

    personaForSession(scopeKey: string): PersonaRecord | undefined {
      if (!isPersonaBindingKey(scopeKey)) return undefined;
      const row = db
        .prepare(
          `SELECT personas.* FROM persona_sessions
           JOIN personas ON personas.id = persona_sessions.persona_id
           WHERE persona_sessions.session_id = ?`,
        )
        .get(scopeKey) as PersonaRow | undefined;
      return row ? toPersonaRecord(row) : undefined;
    },

    proposeEvolution(input: PersonaEvolutionInput): PersonaEvolutionRecord {
      requireWritable();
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
      requireWritable();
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
