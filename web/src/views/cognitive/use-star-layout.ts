import * as React from 'react';
import type { StudioGraph, StudioGraphFilters } from '../../lib/studio-api';
import { ALL_RELATIONS, compactNodeLabel, isOrphan, kindOf,
  type KindFilter, type RelationFilter, type StarLink, type StarNode } from './star-model';

interface LayoutOptions {
  graph: StudioGraph | null;
  kindFilters: Record<KindFilter, boolean>;
  relationFilters: Record<RelationFilter, boolean>;
  showOrphans: boolean;
  showUtterances: boolean;
  memoryFilters: StudioGraphFilters;
  activeFocusId?: string;
}

/** Only the derived graph is mutable. The original API response never receives d3 coordinates. */
export function useStarLayout({ graph, kindFilters, relationFilters, showOrphans, showUtterances, memoryFilters,
  activeFocusId }: LayoutOptions) {
  const { category, sourceTrust, access } = memoryFilters;
  const posCacheRef = React.useRef<Map<string, { x: number; y: number }>>(new Map());
  // 构造稳定且带坐标缓存的 ForceGraph2D 数据集
  const graphData = React.useMemo<{ nodes: StarNode[]; links: StarLink[] }>(() => {
    if (!graph) return { nodes: [], links: [] };
    const visibleNodes: StarNode[] = [];
    const visibleIds = new Set<string>();

    for (const raw of graph.nodes) {
      const kind = kindOf(raw.kind, raw.entityAnchor);
      if (!kindFilters[kind]) continue;
      if (kind === 'utterance' && !showUtterances) continue;
      if (!showOrphans && !category && !sourceTrust && !access && isOrphan(raw) && !raw.entityAnchor && !raw.mediaSha256) continue;
      const cached = posCacheRef.current.get(raw.id);
      visibleIds.add(raw.id);
      visibleNodes.push({
        id: raw.id,
        atomId: raw.atomId,
        scopeKey: raw.scopeKey,
        label: compactNodeLabel(raw),
        fullLabel: raw.label || compactNodeLabel(raw),
        kind,
        rawKind: raw.kind,
        seq: raw.seq,
        isActive: raw.isActive,
        entityAnchor: Boolean(raw.entityAnchor),
        degree: raw.degree ?? 0,
        createdAt: raw.createdAt,
        expiresAt: raw.expiresAt,
        accessCount: raw.accessCount,
        episode: raw.episode,
        openLoop: raw.openLoop,
        sourceTrust: raw.sourceTrust,
        visibility: raw.visibility,
        ...(raw.subjectName ? { subjectName: raw.subjectName } : {}),
        ...(raw.authorRole ? { authorRole: raw.authorRole } : {}),
        ...(raw.authorId ? { authorId: raw.authorId } : {}),
        ...(raw.authorName ? { authorName: raw.authorName } : {}),
        ...(raw.mediaSha256 ? { mediaSha256: raw.mediaSha256 } : {}),
        ...(cached ? { x: cached.x, y: cached.y } : {}),
      });
    }

    const visibleLinks: StarLink[] = [];
    for (const edge of graph.edges) {
      const rel = edge.relation as RelationFilter;
      if (ALL_RELATIONS.includes(rel) && !relationFilters[rel]) continue;
      if (!visibleIds.has(edge.src) || !visibleIds.has(edge.dst)) continue;
      visibleLinks.push({
        id: edge.id,
        linkId: edge.linkId,
        source: edge.src,
        target: edge.dst,
        srcId: edge.src,
        dstId: edge.dst,
        relation: edge.relation,
        weight: edge.weight,
        ...(edge.evidence ? { evidence: edge.evidence } : {}),
      });
    }

    return { nodes: visibleNodes, links: visibleLinks };
  }, [graph, kindFilters, relationFilters, showOrphans, showUtterances, category, sourceTrust, access]);

  // 计算 1 跳邻接表（用于点亮星座邻域 & 抽屉里的一键飞跃）
  const adjacencyMap = React.useMemo(() => {
    const map = new Map<string, Array<{ targetId: string; relation: string; linkId: string }>>();
    for (const link of graphData.links) {
      const s = link.srcId;
      const t = link.dstId;
      if (!map.has(s)) map.set(s, []);
      if (!map.has(t)) map.set(t, []);
      map.get(s)!.push({ targetId: t, relation: link.relation, linkId: link.linkId });
      map.get(t)!.push({ targetId: s, relation: link.relation, linkId: link.linkId });
    }
    return map;
  }, [graphData.links]);

  const nodeById = React.useMemo(() => {
    const map = new Map<string, StarNode>();
    for (const node of graphData.nodes) map.set(node.id, node);
    return map;
  }, [graphData.nodes]);

  const focusNeighbors = React.useMemo(() => {
    const set = new Set<string>();
    if (!activeFocusId) return set;
    set.add(activeFocusId);
    for (const edge of adjacencyMap.get(activeFocusId) ?? []) {
      set.add(edge.targetId);
    }
    return set;
  }, [activeFocusId, adjacencyMap]);

  const rememberLayout = React.useCallback(() => {
    for (const node of graphData.nodes) {
      if (typeof node.x === 'number' && typeof node.y === 'number') {
        posCacheRef.current.set(node.id, { x: node.x, y: node.y });
      }
    }
  }, [graphData.nodes]);
  return { graphData, nodeById, adjacencyMap, focusNeighbors, rememberLayout };
}
