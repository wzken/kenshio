import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SHARING_DDL } from '../runtime/meme-sharing.ts';

// No conversation viewer exists during a backup. Only independent, approved
// public originals are eligible. Never resolve a share's source or list blobs.
export function checkBackupMedia(snapshot: DatabaseSync, dataDir: string) {
  try {
    const sharing = snapshot.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='media_meme_shares'").get();
    if (sharing?.sql !== SHARING_DDL || !fs.constants.O_NOFOLLOW) return;
    const limit = 100;
    const rows = snapshot.prepare(`SELECT sha256, ext, bytes FROM main.media_assets AS asset
      WHERE scope_key='global' AND visibility='public' AND review_status='approved' AND source_atom_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM main.media_meme_shares WHERE public_seq=asset.seq)
      ORDER BY created_at DESC LIMIT ?`).all(limit + 1);
    const result = { matched: 0, missing: 0, mismatch: 0, unchecked: 0, limited: rows.length > limit };
    let budget = 16 * 1024 * 1024;
    const buffer = Buffer.alloc(64 * 1024);
    for (const { sha256, ext, bytes } of rows.slice(0, limit)) {
      if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || typeof ext !== 'string' || !/^[a-z0-9]{1,12}$/.test(ext)
        || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > budget) {
        result.unchecked++;
        continue;
      }
      try {
        let dir = dataDir;
        for (const part of ['', 'media', 'blobs', sha256.slice(0, 2)]) {
          dir = path.join(dir, part);
          if (!fs.lstatSync(dir).isDirectory()) throw new Error('非普通目录');
        }
        const file = path.join(dir, `${sha256}.${ext}`);
        const before = fs.lstatSync(file);
        if (!before.isFile() || before.nlink !== 1) throw new Error('非独立文件');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const current = fs.fstatSync(fd);
          if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.nlink !== 1
            || fs.realpathSync(file) !== path.join(fs.realpathSync(dataDir), 'media', 'blobs', sha256.slice(0, 2), `${sha256}.${ext}`)) {
            throw new Error('文件已变化');
          }
          if (current.size !== bytes) { result.mismatch++; continue; }
          budget -= bytes;
          const hash = createHash('sha256');
          for (let left = bytes; left > 0;) {
            const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
            if (!count) throw new Error('读取中断');
            hash.update(buffer.subarray(0, count));
            left -= count;
          }
          if (fs.fstatSync(fd).ctimeMs !== current.ctimeMs) result.unchecked++;
          else if (hash.digest('hex') === sha256) result.matched++;
          else result.mismatch++;
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.missing++;
        else result.unchecked++;
      }
    }
    return result;
  } catch {
    // No reliable public projection: this is not a failed ledger backup.
    return undefined;
  }
}
