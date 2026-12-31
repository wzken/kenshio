import type { Ref } from 'react';

export interface SaveOutcome {
  requiresRestart?: boolean;
  warning?: string;
}

export interface DraftEditor {
  save: () => Promise<SaveOutcome>;
  discard: () => void;
}

export interface DraftControls {
  editorRef: Ref<DraftEditor>;
  onDirtyChange: (dirty: boolean) => void;
  onSave: () => void;
  saving: boolean;
}

export interface ModuleResult extends SaveOutcome {
  id: string;
  failure?: string;
}

/** Snapshot the whole page, not the currently filtered list. Failed writes stay dirty. */
export function dirtyModuleIds(dirty: Record<string, boolean>) {
  return Object.keys(dirty).filter((id) => dirty[id]);
}

export async function saveDrafts(ids: readonly string[], save: (id: string) => Promise<SaveOutcome>) {
  const results: ModuleResult[] = [];
  for (const id of ids) {
    try {
      results.push({ id, ...await save(id) });
    } catch (error) {
      results.push({ id, failure: error instanceof Error && error.message || '保存失败，请检查配置后重试' });
    }
  }
  return results;
}

export function mergeResults(previous: Record<string, ModuleResult>, results: readonly ModuleResult[]) {
  const next = { ...previous };
  for (const result of results) {
    // A failed write cannot cancel a previously reported restart requirement.
    next[result.id] = result.failure ? { ...result, requiresRestart: previous[result.id]?.requiresRestart } : result;
  }
  return next;
}
