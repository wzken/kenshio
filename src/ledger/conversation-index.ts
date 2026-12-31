// Keep the predicates identical in DDL and reads: SQLite matches expression indexes syntactically.
// Every JSON operation in an indexed expression must also be safe for malformed metadata.
export function conversationColumns(prefix: '' | 'a.') {
  const meta = `${prefix}meta`;
  const source = `json_extract(${meta},'$.source')`;
  const instanceType = `json_type(${meta},'$.instanceId')`;
  return {
    eligible: `${prefix}kind = 'utterance' AND ${prefix}is_active = 1 AND CASE WHEN json_valid(${meta}) THEN
      json_type(${meta}) = 'object' AND (${instanceType} IS NULL OR ${instanceType} IN ('null','text')) AND (
        ${source} = 'reply.send' OR (${source} IS NULL AND ${prefix}author_id IS NOT NULL
          AND COALESCE(json_extract(${meta},'$.origin'),'inbound') = 'inbound')) END`,
    instance: `CASE WHEN json_valid(${meta}) THEN json_extract(${meta},'$.instanceId') END`,
    impulse: `CASE WHEN json_valid(${meta}) THEN CASE WHEN ${source} = 'reply.send'
      AND json_type(${meta},'$.impulseId') = 'text' THEN json_extract(${meta},'$.impulseId') END END`,
  };
}

const columns = conversationColumns('');
export const CONVERSATION_DDL = [
  `CREATE INDEX IF NOT EXISTS idx_atoms_conversations
    ON atoms (scope_key, persona_id, visibility, adapter_id, ${columns.instance}, ${columns.impulse}, created_at)
    WHERE ${columns.eligible};`,
  `CREATE TABLE IF NOT EXISTS conversation_revisions (
      scope_key TEXT NOT NULL, persona_id TEXT, revision INTEGER NOT NULL
    );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_conversation_partition
      ON conversation_revisions(scope_key, persona_id IS NULL, COALESCE(persona_id,''));`,
  ...[['insert', 'INSERT'], ['update', 'UPDATE OF meta, is_active']].map(([name, event]) =>
    `CREATE TRIGGER IF NOT EXISTS trg_conversation_${name}
      AFTER ${event} ON atoms WHEN NEW.kind = 'utterance'
      BEGIN
        INSERT INTO conversation_revisions(scope_key, persona_id, revision) VALUES (NEW.scope_key, NEW.persona_id, 1)
        ON CONFLICT DO UPDATE SET revision = revision + 1;
      END;`),
];
