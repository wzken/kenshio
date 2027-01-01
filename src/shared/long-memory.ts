/** Plain values shared by Studio and the offline benchmark. No engine imports. */
export const LONG_MEMORY_PRESETS = [
  { id: 'baseline', limit: 8, charBudget: 2000 },
  { id: 'balanced', limit: 6, charBudget: 1200 },
  { id: 'compact', limit: 4, charBudget: 800 },
  { id: 'lean', limit: 3, charBudget: 480 },
] as const;

export const LONG_MEMORY_CATEGORIES = {
  retention: '长期保持', synthesis: '跨次整合', updates: '事实更替', time: '时间与计划',
  privacy: '范围隔离', abstention: '无证据弃答', identity: '同名辨析', graph: '关系扩展',
} as const;

export type LongMemoryCategory = keyof typeof LONG_MEMORY_CATEGORIES;
export type LongMemorySplit = 'train' | 'holdout';

export interface LongMemoryScore {
  queries: number;
  passed: number;
  /** Required facts and how many survived packing with their answer-bearing text. */
  targets: number;
  hits: number;
  noise: number;
  /** Number of questions that exposed any forbidden scope or persona. */
  leaks: number;
  /** Questions requiring an empty result, and how many actually returned none. */
  abstentions: number;
  correctAbstentions: number;
  chars: number;
  estimatedTokens: number;
  p95Ms: number;
  /** Ratios use 0..1; a zero denominator returns 0. */
  hitRate: number;
  precision: number;
  abstentionRate: number;
}

export interface LongMemoryStrategy {
  id: string;
  limit: number;
  charBudget: number;
  train: LongMemoryScore;
  holdout: LongMemoryScore;
  overall: LongMemoryScore;
  byCategory: Record<LongMemoryCategory, LongMemoryScore>;
  failures: Array<{ id: string; category: LongMemoryCategory; split: LongMemorySplit; query: string; reason: string }>;
}

export interface LongMemoryReport {
  suite: string;
  startedAt: number;
  durationMs: number;
  days: number;
  scopes: number;
  atoms: number;
  queries: number;
  strategies: LongMemoryStrategy[];
  baselineId: 'baseline';
  /** null means the observed comparison did not demonstrate an eligible improvement. */
  recommendedId: string | null;
  reason: string;
}
