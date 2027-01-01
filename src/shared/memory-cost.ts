/** UTC days match the memory worker's token budget. No prompt, trace or user identifiers. */
export const memoryStages = ['distill', 'episode', 'reconciliation', 'profile-synthesis'] as const;
export type MemoryStage = typeof memoryStages[number];
export interface MemoryUsage {
  stage: MemoryStage;
  model: string | null;
  reports: number;
  input: number;
  cached: number;
  output: number;
}
export interface MemoryCostDay {
  day: string;
  budgetTokens: number | null;
  usage: MemoryUsage[];
  attempts: number;
  failures: number;
  invalid: number;
}
export interface MemoryCostReport {
  scopeKey: string | null;
  days: 7 | 30;
  generatedAt: number;
  recording: boolean;
  global: MemoryCostDay[];
  context: {
    samples: number;
    skipped: number;
    truncated: boolean;
    segments: [number, number, number, number];
  } | null;
}

// Never project URLs, credentials, arbitrary session strings or headers as a model identifier.
export function validCostModel(model: unknown): model is string {
  return typeof model === 'string' && model.length <= 180 && !/(?:sk-|ghp_|github_pat_|bearer|token=|api[-_]?key)/i.test(model)
    && /^[a-z0-9_.-]{1,64}\/[a-z0-9_.-][a-z0-9_./:+-]*$/i.test(model);
}
