import * as React from 'react';
import { fetchEvidence, fetchHealth, type StudioEvidence, type StudioHealth } from '../../lib/studio-api';
import { friendlyError } from '../../lib/ui-errors';
import { authHeaders } from '../../lib/utils';

interface CachedBlobImage {
  status: 'loading' | 'ready' | 'error';
  img?: HTMLImageElement;
  objectUrl?: string;
}

export function scopedMediaUrl(sha: string, scopeKey: string): string {
  return `/api/media/blobs/${encodeURIComponent(sha)}?scopeKey=${encodeURIComponent(scopeKey)}`;
}

export type MemorySelection = ReturnType<typeof useMemorySelection>;

/** The list and the graph share the exact same scope and evidence checks. */
export function useMemorySelection(scopeKey: string, reload: number) {
  const [health, setHealth] = React.useState<StudioHealth | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | undefined>();
  const [detail, setEvidence] = React.useState<StudioEvidence | null>(null);
  const evidence = detail?.atom.id === selectedId ? detail : null;
  const [evidenceError, setEvidenceError] = React.useState('');
  const [evidenceLoading, setEvidenceLoading] = React.useState(false);
  const [lightboxUrl, setLightboxUrl] = React.useState<string | null>(null);
  const [imageCacheTick, setImageCacheTick] = React.useState(0);
  const imageCacheRef = React.useRef<Map<string, CachedBlobImage>>(new Map());
  // 卸载时释放全部已创建的 Blob ObjectURL，避免内存泄漏。
  React.useEffect(() => {
    const cache = imageCacheRef.current;
    return () => {
      for (const entry of cache.values()) {
        if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
      }
      cache.clear();
    };
  }, []);

  // 带鉴权加载 `/api/media/blobs/:sha256` 并缓存为 HTMLImageElement（供星图微缩图与抽屉原图共用）。
  const ensureBlobImage = React.useCallback((sha: string, scopeKey: string) => {
    const url = scopedMediaUrl(sha, scopeKey);
    const cache = imageCacheRef.current;
    if (cache.has(url)) return;
    cache.set(url, { status: 'loading' });
    fetch(url, {
      headers: authHeaders(),
      credentials: 'same-origin',
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        if (!cache.has(url)) return;
        const objectUrl = URL.createObjectURL(blob);
        cache.set(url, { status: 'loading', objectUrl });
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => {
          if (!cache.has(url)) return;
          cache.set(url, { status: 'ready', img, objectUrl });
          setImageCacheTick((n) => n + 1);
        };
        img.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          cache.set(url, { status: 'error' });
        };
        img.src = objectUrl;
      })
      .catch(() => {
        cache.set(url, { status: 'error' });
      });
  }, []);

  // 拉取记忆健康度
  React.useEffect(() => {
    if (!scopeKey) {
      setHealth(null);
      return;
    }
    let cancelled = false;
    fetchHealth(scopeKey)
      .then((next) => {
        if (!cancelled) setHealth(next.scopeKey === scopeKey ? next : null);
      })
      .catch(() => {
        if (!cancelled) setHealth(null);
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, reload]);

  // 选中节点时加载证据溯源与关联详情
  React.useEffect(() => {
    setEvidenceError('');
    setEvidence(null);
    if (!selectedId || !scopeKey) {
      setEvidenceLoading(false);
      return;
    }
    let cancelled = false;
    setEvidenceLoading(true);
    fetchEvidence(selectedId, scopeKey)
      .then((next) => {
        if (cancelled) return;
        if (next.atom.id !== selectedId || !('scopeKey' in next.atom) || next.atom.scopeKey !== scopeKey) {
          throw new Error('记忆详情与当前选择不匹配');
        }
        setEvidence(next);
        if (next.atom.mediaSha256) ensureBlobImage(next.atom.mediaSha256, scopeKey);
      })
      .catch((err: unknown) => {
        if (!cancelled) setEvidenceError(friendlyError(err));
      })
      .finally(() => {
        if (!cancelled) setEvidenceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, scopeKey, reload, ensureBlobImage]);


  const selectedMediaUrl = evidence?.atom.mediaSha256 ? scopedMediaUrl(evidence.atom.mediaSha256, scopeKey) : '';
  const mediaSrc = imageCacheRef.current.get(selectedMediaUrl)?.objectUrl;
  return { health, selectedId, setSelectedId, evidence, evidenceError, evidenceLoading, lightboxUrl, setLightboxUrl,
    imageCacheTick, imageCacheRef, ensureBlobImage, mediaSrc };
}
