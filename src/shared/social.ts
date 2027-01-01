/** Browser and server share one local-only social prediction contract. Predictions never grant permission. */
export type Participation = 'called' | 'natural' | 'lively';
export type SocialAction = 'silent' | 'wait' | 'react' | 'repeat' | 'break' | 'banter' | 'ask' | 'meme' | 'chat' | 'task';
export interface SocialProfile {
  initiative: 'quiet' | 'balanced' | 'outgoing';
  tone: 'plain' | 'warm' | 'playful' | 'dry' | 'serious';
  brevity: 'brief' | 'normal' | 'detailed';
  interests: string[];
  avoid: string[];
  familiarOnly: boolean;
  interestDriven: boolean;
  noInitiative: boolean;
  noMeme: boolean;
  noRepeat: boolean;
  noTease: boolean;
  summary: string[];
}
export interface SceneLine {
  id: string;
  speaker: string;
  text: string;
  at: number;
  target: 'bot' | 'other' | 'open' | 'unknown';
  bot?: boolean;
  image?: boolean;
  replyTo?: string;
  thread?: string;
}
export interface SocialScene {
  current: SceneLine;
  /** Subset of same-scope lines; never transfer speakers' identifiers to a model. */
  related: SceneLine[];
  topic: string;
  mood: 'neutral' | 'fun' | 'support' | 'serious' | 'conflict';
  pace: 'slow' | 'normal' | 'fast';
  repeats: number;
  unfinished: boolean;
  resolved: boolean;
  task: boolean;
  openQuestion: boolean;
  expiresAt: number;
}
export interface SocialSignals {
  familiar?: boolean;
  /** Past verified conversations, no longer recent enough for familiar-only behavior. */
  distant?: boolean;
  /** Temporary tone only. Never a diagnosis, a fact to quote, or a reason to speak. */
  toneCue?: 'gentle' | 'ease' | 'bright';
  /** A confirmed voluntary action is cooling down. Silence is not a rejection. */
  rest?: 'play' | 'media';
  /** Small bounded adjustment from evidenced group interaction. Never a permission. */
  adjustment?: number;
  callback?: string;
  staleCallback?: boolean;
  muted?: boolean;
}
export interface SocialDecision {
  action: SocialAction;
  reason: string;
  /** Only safe local text, e.g. exact allowlisted echo; never hardcode a guessed fact. */
  text?: string;
  /** Short behavior direction; no verbatim identifiers or raw personality text. */
  hint?: string;
  expiresAt: number;
}
export interface SocialInput {
  profile: SocialProfile;
  scene: SocialScene;
  mode: Participation;
  now: number;
  signals?: SocialSignals;
  canReact?: boolean;
  canMeme?: boolean;
}
