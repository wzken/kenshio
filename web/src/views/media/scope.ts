export type ScopeMode = 'session' | 'global' | 'all';

/** 保留字只能由范围切换进入，不能从会话手填或跨页预填进入。 */
export function mediaScope(mode: ScopeMode, session: string) {
  const key = session.trim();
  if (mode !== 'session') return mode;
  return key === 'global' || key === 'all' ? '' : key;
}

/** 全部范围下同一 SHA 会导出其所有范围记录，公共库也必须明确传 scopeKey。 */
export function mediaExportTarget(scopeKey: string, selected: number): { scopeKey: string } | { all: true } | null {
  if (!scopeKey || (!selected && (scopeKey === 'all' || scopeKey === 'global'))) return null;
  return scopeKey === 'all' ? { all: true } : { scopeKey };
}
