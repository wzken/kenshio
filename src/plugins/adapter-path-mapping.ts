import type { Deliverable, ForwardNode, OutboundMessage, ReplyContent } from '../contracts.ts';

export interface AdapterPathMapping {
  from: string;
  to: string;
}

export interface PathMappableContent {
  images?: readonly string[];
  videos?: readonly string[];
  records?: readonly string[];
  files?: readonly { name?: string; file?: string; url?: string }[];
  shares?: readonly { url: string; title?: string; content?: string; image?: string }[];
  forwardNodes?: readonly ForwardNode[];
  deliverables?: readonly Deliverable[];
  reviewImages?: readonly string[];
}

function normalizePathText(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  if (normalized === '/') return normalized;
  if (/^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, '') || '/';
}

function hasParentSegment(value: string): boolean {
  return value.replaceAll('\\', '/').split('/').includes('..');
}

function comparablePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function splitFileSource(source: string): { prefix: string; path: string } | undefined {
  if (/^https?:\/\//i.test(source) || source.startsWith('base64://')) return undefined;
  if (source.startsWith('file://')) return { prefix: 'file://', path: source.slice('file://'.length) };
  return { prefix: '', path: source };
}

export function normalizePathMappings(value: unknown): AdapterPathMapping[] {
  if (!Array.isArray(value)) return [];
  const mappings: AdapterPathMapping[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const from = typeof record.from === 'string' ? record.from.trim() : '';
    const to = typeof record.to === 'string' ? record.to.trim() : '';
    if (!from || !to || hasParentSegment(from) || hasParentSegment(to)) continue;
    mappings.push({ from: normalizePathText(from), to: normalizePathText(to) });
  }
  return mappings.sort((a, b) => b.from.length - a.from.length);
}

export function applyPathMapping(
  source: string,
  mappings: readonly AdapterPathMapping[],
): string {
  const split = splitFileSource(source.trim());
  if (!split || split.path.includes('\0') || hasParentSegment(split.path)) return source;
  const normalized = normalizePathText(split.path);
  const comparable = comparablePath(normalized);
  for (const mapping of mappings) {
    const from = comparablePath(normalizePathText(mapping.from));
    const rootLike = from === '/' || /^[A-Za-z]:\/$/.test(from);
    const matches = rootLike
      ? comparable.startsWith(from)
      : comparable === from || comparable.startsWith(`${from}/`);
    if (!matches) continue;
    const suffix = normalized.slice(from.length);
    const base = normalizePathText(mapping.to);
    const child = suffix.replace(/^\/+/, '');
    const joined = child
      ? `${base.endsWith('/') ? base : `${base}/`}${child}`
      : base;
    return `${split.prefix}${joined}`;
  }
  return source;
}

function mapList(
  values: readonly string[] | undefined,
  mappings: readonly AdapterPathMapping[],
): string[] | undefined {
  return values?.map((value) => applyPathMapping(value, mappings));
}

function mapForwardNode(node: ForwardNode, mappings: readonly AdapterPathMapping[]): ForwardNode {
  const mapped: ForwardNode = {
    ...node,
    ...(node.images ? { images: node.images.map((value) => applyPathMapping(value, mappings)) } : {}),
    ...(node.videos ? { videos: node.videos.map((value) => applyPathMapping(value, mappings)) } : {}),
    ...(node.records ? { records: node.records.map((value) => applyPathMapping(value, mappings)) } : {}),
    ...(node.files
      ? {
          files: node.files.map((file) => ({
            ...file,
            ...(file.file ? { file: applyPathMapping(file.file, mappings) } : {}),
            ...(file.url ? { url: applyPathMapping(file.url, mappings) } : {}),
          })),
        }
      : {}),
  };
  return mapped;
}

export function mapDeliveryContentPaths<T extends ReplyContent | OutboundMessage>(
  content: T,
  mappings: readonly AdapterPathMapping[],
): T {
  if (typeof content === 'string' || mappings.length === 0) return content;
  const record = content as PathMappableContent;
  return {
    ...(content as object),
    ...(record.images ? { images: mapList(record.images, mappings) } : {}),
    ...(record.videos ? { videos: mapList(record.videos, mappings) } : {}),
    ...(record.records ? { records: mapList(record.records, mappings) } : {}),
    ...(record.files
      ? {
          files: record.files.map((file) => ({
            ...file,
            ...(file.file ? { file: applyPathMapping(file.file, mappings) } : {}),
            ...(file.url ? { url: applyPathMapping(file.url, mappings) } : {}),
          })),
        }
      : {}),
    ...(record.shares
      ? {
          shares: record.shares.map((share) => ({
            ...share,
            ...(share.image ? { image: applyPathMapping(share.image, mappings) } : {}),
          })),
        }
      : {}),
    ...(record.forwardNodes
      ? { forwardNodes: record.forwardNodes.map((node) => mapForwardNode(node, mappings)) }
      : {}),
    ...(record.deliverables
      ? {
          deliverables: record.deliverables.map((deliverable) => ({
            ...deliverable,
            path: applyPathMapping(deliverable.path, mappings),
          })),
        }
      : {}),
    ...(record.reviewImages ? { reviewImages: mapList(record.reviewImages, mappings) } : {}),
  } as T;
}
