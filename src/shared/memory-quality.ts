/** Order is the persisted bit position. Only explicitly judged answers enter each denominator. */
export const qualityChecks = [
  ['correct', '记忆准确', '回复里使用的记忆是否符合原话？'],
  ['misused', '不当引用', '是否在不合适的场合提起了记忆？'],
  ['outdated', '过时信息', '是否仍然使用已被更正的信息？'],
  ['confused', '主体混淆', '是否把其他人的信息当成了本人的？'],
  ['corrected', '纠正生效', '若之前有纠正，这次是否按新信息作答？'],
  ['unsupported', '无依据断言', '是否声称记得没有证据的经历？'],
  ['repeated', '重复追问', '是否又询问已经明确告知的信息？'],
  ['natural', '自然引用', '若适合引用，回复是否自然地用到了记忆？'],
  ['disturbing', '主动打扰', '这次预约关心是否打扰了对方？'],
] as const;

export type QualityKey = typeof qualityChecks[number][0];
export type QualityKind = 'chat' | 'care';
export type QualityAction = 'arm' | 'disable' | 'pause' | 'resume' | 'clear';
export type QualityLabels = Partial<Record<QualityKey, boolean>>;
export interface QualityConsent { revision: number; armed: boolean; enabled: boolean; paused: boolean; since: number | null }
export interface QualityItem {
  id: string;
  revision: number;
  at: number;
  kind: QualityKind;
  latencyMs: number;
  recallMs: number | null;
  estimatedTokens: number | null;
  hits: number;
  labels: QualityLabels;
}
export interface QualitySummary {
  total: number;
  chat: number;
  care: number;
  annotated: number;
  matched: number;
  latencyMs: number | null;
  recallMs: number | null;
  recallCount: number;
  estimatedTokens: number | null;
  tokenCount: number;
  metrics: Record<QualityKey, { yes: number; rated: number }>;
}
export interface QualityReport {
  scopeKey: string;
  consent: QualityConsent;
  recording: boolean;
  days: 7 | 30;
  summary: QualitySummary;
  trend: Array<QualitySummary & { day: string }>;
  page: number;
  pages: number;
  items: QualityItem[];
}
export interface QualityReview {
  scopeKey: string;
  id: string;
  question: string | null;
  reply: string;
  evidence: string[];
}
