import type { ChatType, DecorateOptions, DecoratedReply, MediaAsset } from '../../contracts.ts';

export interface DecorateContext {
  chatType?: ChatType;
  quote?: boolean | string;
  ats?: readonly string[];
  hasImages?: boolean;
  hasForward?: boolean;
  now?: number;
  randomSeed?: number;
  memes?: readonly MediaAsset[];
}

function cleanup(text: string, rule: string | undefined): string {
  if (!rule) return text.trim();
  try {
    return text.replace(new RegExp(rule, 'g'), '').trim();
  } catch {
    return text.trim();
  }
}

function deterministicDelays(
  count: number,
  options: DecorateOptions,
  seedValue: number | undefined,
): number[] {
  const [min, max] = options.delayRangeMs ?? [500, 1500];
  if (options.delayMode === 'log') {
    return Array.from({ length: count }, (_, index) => Math.round(Math.log2(index + 2) * 500));
  }
  let seed = (seedValue ?? 1) >>> 0;
  return Array.from({ length: count }, () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const ratio = seed / 0x1_0000_0000;
    return Math.round(min + ratio * Math.max(0, max - min));
  });
}

function splitWord(content: string, threshold: number): string[] {
  const words = content.split(/\s+/).filter(Boolean);
  const segments: string[] = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > threshold && current) {
      segments.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) segments.push(current);
  return segments;
}

/** 按标点切分并保留标点；围栏代码块内（含其中的标点）永不切分。 */
function splitRegex(content: string, regexSource: string | undefined, threshold: number): string[] {
  let matcher: RegExp;
  try {
    matcher = new RegExp(`\`\`\`|(?:${regexSource ?? '[。！？!?]'})+`, 'g');
  } catch {
    matcher = /```|(?:[。！？!?])+/g;
  }
  const segments: string[] = [];
  let start = 0;
  let inFence = false;
  for (const match of content.matchAll(matcher)) {
    if (match[0] === '```') {
      inFence = !inFence;
      continue;
    }
    if (inFence || match.index === undefined) continue;
    const end = match.index + match[0].length;
    const part = content.slice(start, end).trim();
    if (part) segments.push(part);
    start = end;
  }
  const tail = content.slice(start).trim();
  if (tail) segments.push(tail);
  if (segments.length > 1) return segments;
  if (content.length <= threshold) return [content];
  return chunkOutsideFences(content, threshold);
}

/** 超长无标点文本按字数兜底切块；代码围栏整体保留为一个不可拆块。 */
function chunkOutsideFences(content: string, threshold: number): string[] {
  const fences = [...content.matchAll(/```[\s\S]*?(?:```|$)/g)]
    .filter((match) => match.index !== undefined)
    .map((match) => ({ start: match.index!, end: match.index! + match[0].length }));
  const chunks: string[] = [];
  let cursor = 0;
  let fenceIndex = 0;
  let current = '';
  while (cursor < content.length) {
    const fence = fences[fenceIndex];
    if (fence && cursor === fence.start) {
      current += content.slice(fence.start, fence.end);
      cursor = fence.end;
      fenceIndex += 1;
      if (current.length >= threshold) {
        chunks.push(current.trim());
        current = '';
      }
      continue;
    }
    const plainEnd = fence ? fence.start : content.length;
    const take = Math.max(1, Math.min(threshold - current.length, plainEnd - cursor));
    current += content.slice(cursor, cursor + take);
    cursor += take;
    if (current.length >= threshold) {
      chunks.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.filter(Boolean);
}

export function decorateReply(
  content: string,
  options: DecorateOptions = {},
  context: DecorateContext = {},
): DecoratedReply {
  const threshold = Math.max(1, Math.floor(options.segmentThreshold ?? 150));
  const prefix = options.replyPrefix ?? '';
  const quote = context.quote;
  const ats = context.ats;
  const forwardThreshold = Math.max(1, Math.floor(options.forwardThreshold ?? 1500));

  if (context.chatType === 'group' && content.length >= forwardThreshold) {
    const text = `${prefix}${content}`;
    return {
      segments: Object.freeze([text]),
      delaysMs: Object.freeze([0]),
      forward: true,
      forwardNodes: Object.freeze([{ name: '合并转发', text }]),
      ...(quote !== undefined ? { quote } : {}),
      ...(ats && ats.length > 0 ? { ats: Object.freeze([...ats]) } : {}),
    };
  }

  let segments: string[];
  if (options.segmentedReply === false || context.hasImages === true || context.hasForward === true) {
    segments = [content];
  } else if (options.splitMode === 'word') {
    // 代码围栏必须原子保留：word 模式遇到围栏时改走标点切分器。
    segments = content.includes('```')
      ? splitRegex(content, options.splitRegex, threshold)
      : splitWord(content, threshold);
  } else {
    segments = splitRegex(content, options.splitRegex, threshold);
  }
  segments = segments
    .map((segment) => cleanup(segment, options.cleanupRule))
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) segments = [''];
  if (prefix) segments[0] = `${prefix}${segments[0]!}`;

  const delays = deterministicDelays(segments.length, options, context.randomSeed);
  // 注意：`emotionImage` / `context.memes` 是一条**未被内核接线**的可选 seam——
  // 目前 `turn-runner` 只传 `{ chatType }`，`memes` 恒为 undefined，因此这里永远命中不到。
  // 真正生效的自主发图链路是 `send_meme` → reason-loop 收集 → `OutboundMessage.images`。
  // 保留该分支是为了让"装饰层配图"这个能力仍可被显式组装（单测覆盖），删掉会丢语义。
  const approvedMeme =
    options.emotionImage === true
      ? context.memes?.find((asset) => asset.role === 'meme' && asset.reviewStatus === 'approved')
      : undefined;

  return {
    segments: Object.freeze([...segments]),
    delaysMs: Object.freeze([...delays]),
    forward: false,
    ...(quote !== undefined ? { quote } : {}),
    ...(ats && ats.length > 0 ? { ats: Object.freeze([...ats]) } : {}),
    ...(approvedMeme ? { image: approvedMeme } : {}),
  };
}
