export const MODEL_TASK_ROLES = [
  'chat',
  'vision',
  'asr',
  'distill',
  'judge',
  'coding',
  'embed_text',
  'embed_vision',
] as const;

export type ModelTaskRole = typeof MODEL_TASK_ROLES[number];
