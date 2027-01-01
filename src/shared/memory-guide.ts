/** Projection for the authenticated console. No model IDs, messages, topics or appointment details. */
export type GuideMode = 'full' | 'readonly' | 'off';
export type GuideChoice = 'privacy' | 'assistant' | 'companion';

export interface MemoryGuideReport {
  scopeKey: string | null;
  active: GuideMode;
  saved: GuideMode | null;
  version: string | null;
  storage: boolean;
  recall: boolean;
  chat: boolean;
  distill: boolean;
  vectors: 'unconfigured' | 'ready' | 'unavailable';
  schedule: { paused: boolean; remaining: number; busy: boolean; scanMs: number } | null;
  independent: boolean | null;
  restrictedTopics: number | null;
  care: {
    managed: boolean;
    enabled: boolean;
    proactive: boolean;
    allowed: boolean;
    followUp: boolean;
    pausedByUser: boolean;
    pending: number | null;
    awaitingConsent: number | null;
    reason: string | null;
  } | null;
}

export interface MemoryGuideProbe {
  question: string;
  sample: string;
  matched: boolean;
  isolated: boolean;
}
