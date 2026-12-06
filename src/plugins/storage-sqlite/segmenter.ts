import { quoteFtsTerms, segmentText } from '../../ledger/fts-tokenizer.ts';

export { clearSegmentCache, segmentText } from '../../ledger/fts-tokenizer.ts';

/** Build a safe SQLite FTS5 OR-combined MATCH query from user input. */
export function buildFtsMatchQuery(query: string): string {
  return quoteFtsTerms(segmentText(query));
}

export interface RankedCandidate {
  id: number;
  score?: number;
}

export interface RrfSource {
  weight: number;
  items: RankedCandidate[];
}

export interface RrfResult {
  id: number;
  score: number;
}

/**
 * Reciprocal Rank Fusion: Score(d) = sum( weight / (k + rank) ), rank is 1-based.
 */
export function rrfFuse(sources: RrfSource[], k = 60): RrfResult[] {
  const safeK = Number.isFinite(k) ? Math.max(0, k) : 60;
  const scores = new Map<number, number>();
  for (const src of sources) {
    if (!Number.isFinite(src.weight) || src.weight <= 0 || src.items.length === 0) continue;
    const seenInSource = new Set<number>();
    let rank = 0;
    for (let i = 0; i < src.items.length; i++) {
      const id = src.items[i]!.id;
      if (seenInSource.has(id)) continue;
      seenInSource.add(id);
      rank += 1;
      const contrib = src.weight / (safeK + rank);
      scores.set(id, (scores.get(id) ?? 0) + contrib);
    }
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id - b.id);
}
