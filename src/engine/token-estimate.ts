import type { ChatMessage } from '../contracts.ts';

export const IMAGE_TOKEN_ESTIMATE = 765;
export const AUDIO_TOKEN_ESTIMATE = 500;

const CJK_WEIGHT = 0.6;
const EMOJI_WEIGHT = 2;
const OTHER_WEIGHT = 0.3;

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const EMOJI_CHAR = /\p{Extended_Pictographic}/u;

/** IM 场景的粗略 token 估算：CJK 0.6、Emoji 2、其它字符 0.3。 */
export function estimateTextTokens(text: string): number {
  let total = 0;
  for (const char of text) {
    if (EMOJI_CHAR.test(char)) total += EMOJI_WEIGHT;
    else if (CJK_CHAR.test(char)) total += CJK_WEIGHT;
    else total += OTHER_WEIGHT;
  }
  return Math.ceil(total);
}

export interface TokenEstimateInput {
  text?: string;
  images?: number;
  audios?: number;
  toolCalls?: unknown;
}

function countOf(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function estimateJsonTokens(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return estimateTextTokens(JSON.stringify(value) ?? '');
  } catch {
    return 0;
  }
}

export function estimateTokens(input: TokenEstimateInput): number {
  let total = estimateTextTokens(input.text ?? '');
  total += countOf(input.images) * IMAGE_TOKEN_ESTIMATE;
  total += countOf(input.audios) * AUDIO_TOKEN_ESTIMATE;
  total += estimateJsonTokens(input.toolCalls);
  return total;
}

export function estimateContentTokens(content: ChatMessage['content'] | undefined): number {
  if (!content) return 0;
  if (typeof content === 'string') return estimateTextTokens(content);

  let total = 0;
  let images = 0;
  const texts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'image') images += 1;
  }
  total += estimateTextTokens(texts.join('\n'));
  total += images * IMAGE_TOKEN_ESTIMATE;
  return total;
}

export function estimateMessageTokens(message: ChatMessage): number {
  let total = estimateContentTokens(message.content);
  if (message.reasoning) total += estimateTextTokens(message.reasoning);
  if (message.toolCalls?.length) total += estimateJsonTokens(message.toolCalls);
  return total;
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export function estimateSystemTokens(
  systemPrompt?: string,
  systemBlocks?: readonly { text: string }[],
): number {
  if (systemBlocks?.length) {
    return estimateTextTokens(systemBlocks.map((block) => block.text).join('\n'));
  }
  return estimateTextTokens(systemPrompt ?? '');
}

export function estimateChatTokens(input: {
  systemPrompt?: string;
  systemBlocks?: readonly { text: string }[];
  messages: readonly ChatMessage[];
}): number {
  return estimateSystemTokens(input.systemPrompt, input.systemBlocks) + estimateMessagesTokens(input.messages);
}
