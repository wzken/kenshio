import type { Database, Statement } from 'better-sqlite3';
import type { PrivacyWall, ScopeKey } from '../contracts.ts';
import { createPrivacyWall, parseScopeKey } from '../ledger/privacy.ts';
import { conversationColumns } from '../ledger/conversation-index.ts';
import { error, viewerFor } from './routes.ts';
import type { StudioApiResponse } from './types.ts';

type Partition = { scopeKey: ScopeKey; personaId: string | null };
type Origin = { adapter: string | null; instance: string | null };
type Summary = Origin & { id: number; updated: number; count: number };
type Message = {
  seq: number; created: number; content: string; assistant: number; observed: number;
  author: string | null; authorId: string | null; role: string | null; replyTo: string | null;
};

// Only persisted incoming speech and delivered replies. Never use enriched text, traces,
// tool writes, or arbitrary metadata as a transcript. A reply can inherit provenance
// only from its exact inbound impulse under the same privacy predicate.
function visibleRows(privacy: PrivacyWall, { scopeKey, personaId }: Partition, reference?: PrivacyWall) {
  const viewer = viewerFor(scopeKey);
  const personaContext = personaId === null ? undefined : { personaId, memoryMode: 'persona' as const };
  const own = privacy.clause(viewer, 'a', { personaContext });
  const parent = privacy.clause(viewer, 'p', { personaContext });
  // Only cache the ledger's deterministic, same-scope wall. Custom clauses may depend on
  // other tables or time, so even an unchanged SQL string is not proof of permission.
  function standard(alias: string, clause: ReturnType<PrivacyWall['clause']>) {
    const expected = reference?.clause(viewer, alias, { personaContext });
    return expected && expected.sql === clause.sql && expected.params.length === clause.params.length &&
      expected.params.every((value, i) => value === clause.params[i]);
  }
  const cacheable = standard('a', own) && standard('p', parent);
  const columns = conversationColumns('a.');
  // Keep scope/persona bindings out of SQLite's parameter-sensitive replanning, and
  // allow the detail path to seek by seq instead of ordering an entire partition.
  const sql = `WITH visible AS (
    SELECT a.seq, a.created_at AS created, a.content, a.author_name AS author,
      a.author_id AS authorId, a.sender_role AS role,
      COALESCE(json_extract(a.meta,'$.source') = 'reply.send', 0) AS assistant,
      json_type(a.meta,'$.observed') = 'true' AS observed,
      COALESCE(a.adapter_id, p.adapter_id) AS adapter,
      CASE WHEN ${columns.instance} IS NOT NULL THEN ${columns.instance}
        WHEN json_valid(p.meta) THEN json_extract(p.meta,'$.instanceId') END AS instance,
      CASE WHEN json_extract(a.meta,'$.source') = 'reply.send' THEN
        CASE WHEN json_type(a.meta,'$.platformMessageId') = 'text' THEN json_extract(a.meta,'$.platformMessageId') END
        ELSE a.message_id END AS messageId,
      CASE WHEN json_type(a.meta,'$.replyToMessageId') = 'text' THEN json_extract(a.meta,'$.replyToMessageId') END AS replyTo
    FROM atoms a ${reference ? 'INDEXED BY idx_atoms_conversations' : ''} LEFT JOIN atoms p ON p.id = ${columns.impulse}
      AND (a.adapter_id IS NULL OR a.adapter_id = p.adapter_id)
      AND p.scope_key = a.scope_key AND p.persona_id IS a.persona_id AND p.kind = 'utterance' AND p.is_active = 1
      AND CASE WHEN (${parent.sql}) AND json_valid(p.meta) THEN json_extract(p.meta,'$.origin') = 'inbound'
        AND json_extract(p.meta,'$.source') IS NULL AND p.author_id IS NOT NULL END
    WHERE a.scope_key = CAST(? AS TEXT) AND a.persona_id IS CAST(? AS TEXT) AND ${columns.eligible}
      AND CASE WHEN (${own.sql}) THEN 1 ELSE 0 END
  )`;
  return { sql, params: [...parent.params, scopeKey, personaId, ...own.params], cacheable };
}

function validOrigin({ adapter, instance }: Origin) {
  return [adapter, instance].every(value => value === null ||
    (typeof value === 'string' && /^[\w.:@-]{1,160}$/.test(value)));
}

type CachedPartition = {
  revision: number;
  rows: Summary[];
  search?: { keyword: string; bots: Set<string> };
};
const summaries = new WeakMap<Database, Map<string, CachedPartition>>();
const originKey = (row: Origin) => JSON.stringify([row.adapter, row.instance]);

function list(db: Database, privacy: PrivacyWall, query: URLSearchParams, page: number, nested: boolean) {
  const keyword = (query.get('q') ?? '').trim().toLowerCase();
  const type = query.get('type');
  const source = query.get('source');
  const bot = query.get('bot');
  const sort = query.get('sort');
  if (keyword.length > 100 || (type && !['group', 'private'].includes(type)) ||
      (source && !['platform', 'web', 'unknown'].includes(source)) ||
      (sort && !['newest', 'oldest', 'count'].includes(sort))) return error(400, '筛选条件无效');
  const items = [];
  const bots = new Set<string>();
  const statements = new Map<string, Statement<unknown[], Summary>>();
  const searches = new Map<string, Statement<unknown[], Origin>>();
  const reference = createPrivacyWall(db);
  // A caller's uncommitted revision might be rolled back and later reused.
  const previous = nested ? undefined : summaries.get(db);
  const next = new Map<string, CachedPartition>();
  // Discover partition keys only; no names, counts or contents leave the privacy wall unfiltered.
  const partitions = db.prepare<[], Partition & { revision: number }>(`SELECT scope_key AS scopeKey,
    persona_id AS personaId, revision FROM conversation_revisions`).all();
  for (const { revision, ...partition } of partitions) {
    const scope = parseScopeKey(partition.scopeKey);
    if (!scope || scope.network === 'persona') continue;
    const { sql, params, cacheable } = visibleRows(privacy, partition, reference);
    const key = JSON.stringify([partition.scopeKey, partition.personaId]);
    let entry = cacheable ? previous?.get(key) : undefined;
    if (!entry || entry.revision !== revision) {
      const statement = statements.get(sql) ?? db.prepare<unknown[], Summary>(`${sql}
        SELECT MIN(seq) AS id, MAX(created) AS updated, COUNT(*) AS count,
          MIN(adapter) AS adapter, MIN(instance) AS instance
        FROM visible GROUP BY visible.adapter, visible.instance`);
      statements.set(sql, statement);
      entry = { revision, rows: statement.all(...params).filter(validOrigin) };
    }
    if (cacheable) next.set(key, entry);
    for (const row of entry.rows) {
      const origin = !row.adapter ? 'unknown' : scope.network === 'web' && row.adapter === 'webchat' ? 'web' : 'platform';
      const botKey = originKey(row);
      bots.add(botKey);
      if ((bot && bot !== botKey) || (source && source !== origin) || (type && type !== scope.chatType)) continue;
      if (keyword && ![partition.scopeKey, partition.personaId, row.adapter, row.instance]
        .some(value => value?.toLowerCase().includes(keyword))) {
        if (entry.search?.keyword !== keyword) {
          const search = searches.get(sql) ?? db.prepare<unknown[], Origin>(`${sql}
            SELECT DISTINCT adapter, instance FROM visible WHERE instr(lower(content), ?) > 0
              OR instr(lower(author), ?) > 0 OR instr(lower(authorId), ?) > 0`);
          searches.set(sql, search);
          const matches = search.all(...params, keyword, keyword, keyword).filter(validOrigin);
          entry.search = { keyword, bots: new Set(matches.map(originKey)) };
        }
        if (!entry.search.bots.has(botKey)) continue;
      }
      items.push({ ...partition, ...row, botKey, source: origin, ...scope });
    }
  }
  if (!nested) summaries.set(db, next);
  items.sort((a, b) => (sort === 'count' ? b.count - a.count : 0) ||
    (sort === 'oldest' ? a.updated - b.updated : b.updated - a.updated) || b.id - a.id);
  const pageSize = 30;
  return { status: 200, body: { items: items.slice((page - 1) * pageSize, page * pageSize),
    total: items.length, pageSize, bots: [...bots].sort() } };
}

function history(db: Database, privacy: PrivacyWall, id: number, before: number) {
  const partition = db.prepare<[number], Partition>(`SELECT scope_key AS scopeKey, persona_id AS personaId
    FROM atoms WHERE seq = ? AND kind = 'utterance'`).get(id);
  const scope = partition && parseScopeKey(partition.scopeKey);
  if (!partition || !scope || scope.network === 'persona') return error(404, '对话不可用');
  const { sql, params } = visibleRows(privacy, partition);
  const origin = db.prepare<unknown[], Origin>(`${sql} SELECT adapter, instance FROM visible WHERE seq = ?`).get(...params, id);
  if (!origin || !validOrigin(origin)) return error(404, '对话不可用');
  const same = 'FROM visible WHERE adapter IS ? AND instance IS ?';
  const binding = [...params, origin.adapter, origin.instance];
  const rows = db.prepare<unknown[], Message>(`${sql}
    SELECT seq, created, content, author, authorId, role, assistant, observed, replyTo
    ${same} AND seq < ? ORDER BY seq DESC LIMIT 51`).all(...binding, before);
  const page = rows.slice(0, 50).reverse();
  const ids = page.map(row => row.replyTo).filter(id => typeof id === 'string' && id.length > 0);
  // Resolve all quotes with a single bounded result. Missing provenance, duplicate
  // platform IDs and references to later messages must not reveal any content.
  type Reference = { seq: number; messageId: string; content: string };
  const references = ids.length && origin.adapter ? db.prepare<unknown[], Reference>(`${sql}
    SELECT MIN(seq) AS seq, messageId, substr(content,1,240) AS content ${same}
      AND messageId IN (SELECT value FROM json_each(?)) GROUP BY messageId HAVING COUNT(*) = 1`)
    .all(...binding, JSON.stringify(ids)) : [];
  const messages = page.map(({ replyTo, assistant, observed, ...message }) => {
    const quoted = typeof replyTo === 'string' && replyTo.length > 0;
    const ref = references.find(item => item.messageId === replyTo && item.seq < message.seq);
    return { ...message, assistant: assistant === 1, observed: observed === 1,
      ...(quoted ? { quote: ref?.content ?? null } : {}) };
  });
  return { status: 200, body: { messages, hasEarlier: rows.length > 50 } };
}

export function readConversations(db: Database, privacy: PrivacyWall, query: URLSearchParams): StudioApiResponse {
  const keys = query.has('id') ? ['id', 'before'] : ['q', 'type', 'source', 'bot', 'sort', 'page'];
  for (const key of query.keys()) {
    const value = query.get(key)!;
    if (!keys.includes(key) || query.getAll(key).length !== 1 || value.length > 400 || value.includes('\0') ||
      (['id', 'before', 'page'].includes(key) && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))))) {
      return error(400, '查询参数无效');
    }
  }
  const nested = db.inTransaction;
  return db.transaction(() => query.has('id')
    ? history(db, privacy, Number(query.get('id')), Number(query.get('before') ?? Number.MAX_SAFE_INTEGER))
    : list(db, privacy, query, Number(query.get('page') ?? 1), nested))();
}
