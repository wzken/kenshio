import type { PersonaRecord } from '../contracts.ts';

export function restrictPersonaTools(
  persona: Pick<PersonaRecord, 'toolMode' | 'selectedTools'> | undefined,
  allowedTools?: string[],
): string[] | undefined {
  if (persona?.toolMode === 'none') return [];
  if (persona?.toolMode !== 'selected') return allowedTools;
  if (allowedTools === undefined) return [...persona.selectedTools];
  const selected = new Set(persona.selectedTools);
  return allowedTools.filter((name) => selected.has(name));
}
