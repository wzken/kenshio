export type PreAckEmojiValue = string | number;

export interface PreAckEmojiConfig {
  enable?: boolean;
  emojis?: readonly PreAckEmojiValue[];
  /** 回合结束后保留表情；默认 false，即撤回。 */
  keepOnComplete?: boolean;
}

export interface NormalizedPreAckEmoji {
  enable: boolean;
  emojis: string[];
  keepOnComplete: boolean;
}

export function normalizePreAckEmoji(
  value: unknown,
  defaults: Pick<NormalizedPreAckEmoji, 'emojis'>,
): NormalizedPreAckEmoji {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      enable: false,
      emojis: [...defaults.emojis],
      keepOnComplete: false,
    };
  }
  const record = value as Record<string, unknown>;
  const emojis = Array.isArray(record.emojis)
    ? record.emojis
        .filter((item): item is PreAckEmojiValue => typeof item === 'string' || typeof item === 'number')
        .map((item) => String(item).trim())
        .filter(Boolean)
    : [...defaults.emojis];
  return {
    enable: record.enable === true,
    emojis,
    keepOnComplete: record.keepOnComplete === true,
  };
}

export function pickPreAckEmoji(config: NormalizedPreAckEmoji): string | undefined {
  if (!config.enable || config.emojis.length === 0) return undefined;
  return config.emojis[Math.floor(Math.random() * config.emojis.length)];
}
