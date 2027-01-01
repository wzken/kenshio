import type { NodeObject, LinkObject } from 'react-force-graph-2d';
import type { StudioGraphClaimMetadata, StudioGraphNode } from '../../lib/studio-api';

export type KindFilter = 'entity' | 'claim' | 'directive' | 'utterance';
export type RelationFilter = 'RELATES' | 'SUPERSEDES' | 'DERIVED_FROM';

export interface StarNode extends NodeObject, StudioGraphClaimMetadata {
  id: string;
  atomId: string;
  scopeKey: string;
  label: string;
  fullLabel: string;
  kind: KindFilter;
  rawKind: string;
  seq: number;
  isActive: boolean;
  entityAnchor: boolean;
  degree: number;
  createdAt: number;
  expiresAt?: number;
  accessCount?: number;
  visibility: string;
  subjectName?: string;
  authorRole?: 'user' | 'bot';
  authorId?: string;
  authorName?: string;
  mediaSha256?: string;
}

export interface StarLink extends LinkObject {
  id: string;
  linkId: string;
  source: string | StarNode;
  target: string | StarNode;
  srcId: string;
  dstId: string;
  relation: string;
  weight: number;
  evidence?: string;
}

const RELATION_LABELS: Record<string, string> = {
  RELATES: '语义关联',
  SUPERSEDES: '记忆更新',
  DERIVED_FROM: '提炼来源',
};

export const KIND_META: Record<
  KindFilter,
  {
    label: string;
    starTitle: string;
    starmapColor: string;
    starmapGlowRgb: string;
    classicColor: string;
    dotClass: string;
    badgeStarmap: string;
    badgeClassic: string;
  }
> = {
  entity: {
    label: '核心主题',
    starTitle: '恒星 · 核心主题',
    starmapColor: '#38bdf8',
    starmapGlowRgb: '56, 189, 248',
    classicColor: '#047857',
    dotClass: 'bg-sky-400',
    badgeStarmap: 'bg-sky-400/15 text-sky-200 border border-sky-400/35',
    badgeClassic: 'bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]',
  },
  claim: {
    label: '长期事实',
    starTitle: '行星 · 长期事实',
    starmapColor: '#818cf8',
    starmapGlowRgb: '129, 140, 248',
    classicColor: '#2563eb',
    dotClass: 'bg-indigo-400',
    badgeStarmap: 'bg-indigo-400/15 text-indigo-200 border border-indigo-400/35',
    badgeClassic: 'bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300',
  },
  directive: {
    label: '约定指令',
    starTitle: '星标 · 约定指令',
    starmapColor: '#fbbf24',
    starmapGlowRgb: '251, 191, 36',
    classicColor: '#b45309',
    dotClass: 'bg-amber-400',
    badgeStarmap: 'bg-amber-400/15 text-amber-200 border border-amber-400/35',
    badgeClassic: 'bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  },
  utterance: {
    label: '原始对话',
    starTitle: '星尘 · 原始对话',
    starmapColor: '#94a3b8',
    starmapGlowRgb: '148, 163, 184',
    classicColor: '#64748b',
    dotClass: 'bg-slate-400',
    badgeStarmap: 'bg-slate-400/20 text-slate-200 border border-slate-400/30',
    badgeClassic: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300',
  },
};

export const ALL_KINDS: KindFilter[] = ['entity', 'claim', 'directive'];
export const ALL_RELATIONS: RelationFilter[] = ['RELATES', 'SUPERSEDES', 'DERIVED_FROM'];

export function relationLabel(relation: string): string {
  return RELATION_LABELS[relation] ?? relation;
}

export function kindOf(kind: string, entityAnchor?: boolean): KindFilter {
  if (entityAnchor || kind === 'entity') return 'entity';
  if (kind === 'directive') return 'directive';
  if (kind === 'utterance') return 'utterance';
  return 'claim';
}

export function compactNodeLabel(node: StudioGraphNode): string {
  const entity = Boolean(node.entityAnchor);
  const text = node.label.replace(/\s+/g, ' ').trim();
  if (!text) return `${KIND_META[kindOf(node.kind, entity)].label} #${node.seq}`;
  const limit = entity ? 14 : 18;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function speakerLabel(node: StarNode): string {
  if (node.kind !== 'utterance') return '';
  if (node.authorRole === 'bot') return 'Bot';
  return `用户${node.authorName || node.authorId ? ` · ${node.authorName ?? node.authorId}` : ''}`;
}

export function isOrphan(node: StudioGraphNode): boolean {
  return node.hasEdge === undefined ? (node.degree ?? 0) === 0 : !node.hasEdge;
}

export function endpointId(endpoint: string | StarNode): string {
  return typeof endpoint === 'string' ? endpoint : endpoint.id;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function formatTime(value: number): string {
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

export function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}
