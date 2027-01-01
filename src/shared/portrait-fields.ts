/** Conversation fields use the same keys as the reviewed core-block synthesizer. */
export const portraitSpecs = [
  { id: 'name', key: 'profile:name', label: '称呼', groupLabel: '群名称', limit: 48 },
  { id: 'summary', key: 'profile:summary', label: '画像摘要', groupLabel: '群聊概况', limit: 400 },
  { id: 'interests', key: 'profile:interests', label: '兴趣与话题', groupLabel: '常聊话题', limit: 200 },
  { id: 'boundaries', key: 'profile:boundaries', label: '偏好与边界', groupLabel: '共同偏好与边界', limit: 400 },
  { id: 'rules', key: 'procedural:rules', label: '交流方式', groupLabel: '群内互动规则', limit: 400 },
] as const;

export type PortraitField = typeof portraitSpecs[number]['id'];
export type PortraitChanges = Partial<Record<PortraitField, string>>;

/** The preview and the writer must agree on the exact merged value. Never truncate older interests. */
export function appendInterest(existing: string | undefined, addition: string): string | undefined {
  if (!existing?.trim() || !addition.trim() || existing.includes(addition)) return;
  const next = `${existing}\n${addition}`;
  return next.length <= portraitSpecs.find(spec => spec.id === 'interests')!.limit ? next : undefined;
}
export interface PortraitSuggestion {
  id: string;
  field: PortraitField;
  value: string;
  confidence: number;
  createdAt: number;
  source: 'self' | 'group';
  evidence: Array<{ id: string; seq: number; content: string; createdAt: number }>;
  claimIds: string[];
}
export interface PortraitHistoryEntry {
  id: string;
  field: PortraitField;
  before: string;
  after: string;
  at: number;
  source: 'manual' | 'review' | 'block' | 'suggestion' | 'restore';
  claimIds?: string[];
}
export interface PortraitSnapshot {
  scopeKey: string;
  uid?: string;
  version: string;
  fields: Partial<Record<PortraitField, {
    value: string;
    updatedAt: number;
    source: PortraitHistoryEntry['source'];
    atomId?: string;
  }>>;
  locked: PortraitField[];
  protectedFields: PortraitField[];
  suggestionsEnabled: boolean;
  suggestions: PortraitSuggestion[];
  history: PortraitHistoryEntry[];
}
