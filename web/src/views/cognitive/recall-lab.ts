import { api } from '../../lib/utils.ts';

export const channels = {
  fts: '全文关键词', hot: '热向量', cold: '冷向量', alias: '别名扩展', graph: '关系图谱', time: '时间范围',
};
export const outcomes = {
  selected: '完整注入', clipped: '已按预算截短', budget: '字符预算不足', rank: '排序与去重后未入选',
  corrected: '有更新的同作者表述', temporal: '时间性质不匹配', reserved: '为图谱命中保留席位', weak: '只有弱词法匹配',
};
export const factors = { base: '基础质量', retention: '留存权重', intent: '时间意图', source: '信源修正', date: '日期命中' };
type Channel = keyof typeof channels;
export interface Decision {
  scopeKey: string; atomId: string; seq: number; kind: 'claim' | 'utterance' | 'directive'; preview: string;
  contributions: Array<{ path: Channel; rank: number; score: number }>;
  factors: Record<keyof typeof factors, number>;
  score: number; outcome: keyof typeof outcomes; injected?: string; reserved?: boolean; rank?: number;
  ageDays: number; accessCount: number; confidence: number | null; retentionEligible?: boolean;
}
export interface Trial {
  limit: number; charBudget: number; text: string; estimatedTokens: number;
  hits: Decision[]; excluded: Decision[]; excludedCount: number;
  debug: { paths: Array<{ path: Channel; candidates: number; allowed: number; added: number; supersededDropped: number; ms: number }>;
    ms: number; chars: number; degraded: boolean; truncated: boolean; deduped: number };
}
export interface LabResult { scopeKey: string; baseline: Trial; comparison?: Trial; embeddingAvailable: boolean }
export interface Comparison { limit: number; charBudget: number; excludedAtomIds: string[] }
export interface LabRequest { scopeKey: string; text: string; useEmbedding: boolean; compare?: Comparison }

function validTrial(trial: Trial, scope: string) {
  return typeof trial?.text === 'string' && Array.isArray(trial.hits) && trial.hits.length <= 20
    && Array.isArray(trial.excluded) && trial.excluded.length <= 20 && Array.isArray(trial.debug?.paths)
    && trial.debug.paths.every(p => p && Object.hasOwn(channels, p.path)) && Number.isFinite(trial.debug.ms)
    && trial.debug.chars === trial.text.length && trial.hits.map(row => row?.injected).join('\n') === trial.text
    && [...trial.hits, ...trial.excluded].every(row => row?.scopeKey === scope && typeof row.atomId === 'string' && !!row.atomId
      && Number.isSafeInteger(row.seq) && row.seq > 0 && typeof row.preview === 'string' && Number.isFinite(row.score)
      && Object.hasOwn(outcomes, row.outcome) && row.factors && Object.keys(factors).every(key => Number.isFinite(row.factors[key as keyof typeof factors]))
      && Array.isArray(row.contributions) && row.contributions.every(part => part && Object.hasOwn(channels, part.path) && Number.isFinite(part.score)));
}

export async function runRecallLab(input: LabRequest): Promise<LabResult> {
  const data = await api<LabResult>('POST', '/api/cognitive/recall-lab', input);
  if (!data || data.scopeKey !== input.scopeKey || typeof data.embeddingAvailable !== 'boolean'
    || !validTrial(data.baseline, input.scopeKey) || Boolean(data.comparison) !== Boolean(input.compare)
    || (data.comparison && (!validTrial(data.comparison, input.scopeKey)
      || data.comparison.hits.some(row => input.compare?.excludedAtomIds.includes(row.atomId))))) {
    throw new Error('无法验证实验结果和会话范围，请重试。');
  }
  return data;
}

export function compareHits(a: Trial, b: Trial) {
  const before = new Set(a.hits.map(row => row.atomId));
  const after = new Set(b.hits.map(row => row.atomId));
  return {
    added: b.hits.filter(row => !before.has(row.atomId)).map(row => row.seq),
    removed: a.hits.filter(row => !after.has(row.atomId)).map(row => row.seq),
    delta: b.estimatedTokens - a.estimatedTokens,
  };
}
