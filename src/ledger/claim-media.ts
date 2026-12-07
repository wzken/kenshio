import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, PrivacyWall, ScopeKey, Visibility } from './contracts.ts';
import { createPrivacyWall, parseScopeKey } from './privacy.ts';

const SHA = /^[0-9a-f]{64}$/;

interface MediaPartition {
  scopeKey: ScopeKey;
  visibility: Visibility;
  personaId?: string | null;
}

interface MediaRow {
  sha256: string;
  kind: string;
  caption: string | null;
  transcript: string | null;
  enriched_text: string | null;
}

function mediaShas(primary: unknown, rawMeta: unknown, key: 'inboundMediaShas' | 'relatedMediaShas'): string[] {
  let others: unknown;
  if (typeof rawMeta === 'string') {
    try {
      const meta: unknown = JSON.parse(rawMeta);
      if (meta && typeof meta === 'object' && key in meta) others = (meta as Record<string, unknown>)[key];
    } catch {
      // Historical metadata can be invalid, but the primary attachment is still usable.
    }
  }
  return [...new Set([primary, ...(Array.isArray(others) ? others as unknown[] : [])]
    .filter((value): value is string => typeof value === 'string' && SHA.test(value)))];
}

function readMedia(db: Database, privacy: PrivacyWall, viewer: PrivacyViewer, partition: MediaPartition, shas: readonly string[]): MediaRow[] {
  if (!shas.length || !parseScopeKey(partition.scopeKey)) return [];
  const clause = privacy.clause(viewer, 'm', { visibilityOnly: true });
  const placeholders = shas.map(() => '?').join(', ');
  const rows = db.prepare<unknown[], MediaRow>(`
    SELECT m.sha256, m.kind, m.caption, m.transcript, m.enriched_text FROM media_assets m
    WHERE m.scope_key = ? AND (m.visibility = ? OR m.visibility = 'public') AND m.sha256 IN (${placeholders})
      AND m.review_status = 'approved' AND ${clause.sql}
  `).all(partition.scopeKey, partition.visibility, ...shas, ...clause.params);
  const bySha = new Map(rows.map((row) => [row.sha256, row]));
  return shas.flatMap((sha) => {
    const row = bySha.get(sha);
    return row ? [row] : [];
  });
}

export function claimMediaForSources(db: Database, partition: MediaPartition, sourceIds: readonly string[]): {
  relatedMediaShas: string[];
  mediaSha256?: string;
} {
  const scope = parseScopeKey(partition.scopeKey);
  if (!scope || !sourceIds.length) return { relatedMediaShas: [] };
  const viewer: PrivacyViewer = { scopeKey: partition.scopeKey, network: scope.network, chatType: scope.chatType };
  const privacy = createPrivacyWall(db);
  const clause = privacy.clause(viewer, 'a', partition.personaId
    ? { personaContext: { personaId: partition.personaId, memoryMode: 'persona' } }
    : undefined);
  const placeholders = sourceIds.map(() => '?').join(', ');
  const rows = db.prepare<unknown[], { media_sha256: string | null; meta: string }>(`
    SELECT a.media_sha256, a.meta FROM atoms a
    WHERE a.id IN (${placeholders}) AND a.kind = 'utterance' AND a.scope_key = ?
      AND a.visibility = ? AND a.persona_id IS ? AND ${clause.sql}
    ORDER BY a.seq
  `).all(...sourceIds, partition.scopeKey, partition.visibility, partition.personaId ?? null, ...clause.params);
  const shas = [...new Set(rows.flatMap((row) => mediaShas(row.media_sha256, row.meta, 'inboundMediaShas')))];
  const media = readMedia(db, privacy, viewer, partition, shas);
  const mediaSha256 = (media.find((row) => row.kind === 'image') ?? media[0])?.sha256;
  return { relatedMediaShas: media.map((row) => row.sha256), ...(mediaSha256 ? { mediaSha256 } : {}) };
}

export function claimMediaText(db: Database, privacy: PrivacyWall, viewer: PrivacyViewer, partition: MediaPartition, primary: unknown, meta: unknown): string {
  return readMedia(db, privacy, viewer, partition, mediaShas(primary, meta, 'relatedMediaShas')).map((asset) => {
    const summary = (asset.caption || asset.transcript || asset.enriched_text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return `[关联媒体: ${asset.sha256.slice(0, 8)}${summary ? ` ${summary}` : ''}]`;
  }).join('\n  ');
}

export function visibleMediaImage(db: Database, privacy: PrivacyWall, viewer: PrivacyViewer, atom: MediaPartition, sha: unknown): string | undefined {
  if (typeof sha !== 'string' || !SHA.test(sha)) return undefined;
  const clause = privacy.clause(viewer, 'm', { visibilityOnly: true });
  return db.prepare<unknown[], string>(`
    SELECT m.sha256 FROM media_assets m WHERE m.scope_key = ? AND m.sha256 = ? AND m.kind = 'image'
      AND (m.visibility = ? OR m.visibility = 'public') AND m.review_status = 'approved' AND ${clause.sql}
  `).pluck().get(atom.scopeKey, sha, atom.visibility, ...clause.params);
}
