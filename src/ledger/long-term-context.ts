import type { Database } from 'better-sqlite3';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import type { CoreBlock, LongTermMemoryService, PersonaStore, PrivacyWall } from './contracts.ts';
import { SAFE_SCOPE_KEY_RE } from './privacy.ts';
import { memoryConsentSnapshot } from './memory-consent.ts';

/** Only the selected memory owner reads persistent prompt material. */
export function createLongTermContext(db: Database, privacy: PrivacyWall, personas: PersonaStore): LongTermMemoryService['context'] {
  return (input, limit) => {
    const consent = memoryConsentSnapshot(db, input.scopeKey);
    const permitted = (row: { label?: string; content: string }) => !consent.restricted(`${row.label ?? ''}\n${row.content}`);
    const clause = privacy.clause(input.viewer, 'b', { personaContext: input.personaContext });
    const blocks = db.prepare<unknown[], Pick<CoreBlock, 'key' | 'label' | 'content'>>(
      `SELECT b.key, b.label, b.content FROM core_blocks b
       WHERE b.scope_key = ? AND ${clause.sql} ORDER BY b.key ASC LIMIT ?`,
    ).all(input.scopeKey, ...clause.params, limit).filter(permitted);
    if (input.skipAutomaticRecall || !SAFE_SCOPE_KEY_RE.test(input.viewer.scopeKey)
        || !PERSONA_SELF_SCOPE_RE.test(`persona:${input.personaId}`)) return { blocks, experiences: [], selfBlocks: [] };
    const recent = personas.listSelfMemories(input.personaId, 4);
    const matches = input.matchingPersonaSelfMemories ?? [];
    const experiences = [...new Map([...recent.slice(0, 1), ...matches, ...recent]
      .map((memory) => [memory.id, memory])).values()].slice(0, 4);
    return { blocks, experiences: experiences.filter(permitted), selfBlocks: personas.listSelfCoreBlocks(input.personaId, 4).filter(permitted) };
  };
}
