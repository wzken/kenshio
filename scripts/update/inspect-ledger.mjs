import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertBackupLedger } from '../../src/ledger/schema.ts';
import { linkedDialogDdl } from '../../src/ledger/linked-dialog.ts';
import { SHARING_DDL } from '../../src/runtime/meme-sharing.ts';
import { inspectOpenedDatabase } from '../../src/plugins/storage-sqlite/index.ts';
import { checkSpace, hostDirectory, privateCopy, readChunks, Refusal, requireSafe, stat, unchanged } from './inspect-files.mjs';

// Independently versioned v1 tables normally checked by selected plugins after
// storage opens. Both marker and table may be absent on an unused feature.
const optionalLayouts = [
  ['conversation-links', 'conversation_links', linkedDialogDdl[0]],
  ['media-runtime', 'media_meme_shares', SHARING_DDL],
  ['ext-cron-intents', 'ext_cron_intents', 'SELECT fingerprint,ts FROM ext_cron_intents INDEXED BY idx_ext_cron_intents_ts LIMIT 0'],
  ['proactive-runtime', 'social_member_boundaries', 'SELECT scope_key,user_id,blocked_at FROM social_member_boundaries LIMIT 0'],
  ['conversation-boundary', 'conversation_boundaries', 'SELECT view_key,checkpoints,current_view,previous_view FROM conversation_boundaries LIMIT 0'],
  ['memory-system', 'memory_learning_holds', 'SELECT batch_id,task,scope_key,persona_id,atom_seq,filter_stage,created_at FROM memory_learning_holds INDEXED BY idx_learning_holds_partition LIMIT 0'],
];

function inspectOptionalTables(db) {
  const marker = db.prepare('SELECT value FROM meta WHERE key=?');
  const definition = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?");
  for (const [owner, name, expected] of optionalLayouts) {
    const version = marker.get(`schema_ver:${owner}`);
    const table = definition.get(name);
    if (!version && !table) continue;
    if (version?.value !== '1' || !table) throw new Error();
    if (expected.startsWith('SELECT ')) db.prepare(expected).all();
    else if (table.sql !== expected) throw new Error();
  }
}

function validate(file, immutable) {
  const uri = pathToFileURL(file).href + (immutable ? '?mode=ro&immutable=1' : '?mode=ro');
  const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    try {
      // Never call storage constructors, migrations, recovery or extension loaders.
      assertBackupLedger(db);
    } catch (error) {
      if (error.message === 'Unsupported ledger schema version 9; expected 10') {
        throw new Refusal('账本格式 9 → 10 不支持自动迁移，请保留原库并人工处理');
      }
      throw new Refusal('账本版本、结构或关联不兼容，请检查原库与备份');
    }
    try {
      // The same storage/cache, cron, usage, research and KB guards as startup.
      if (inspectOpenedDatabase(db) !== 'current') throw new Error();
      inspectOptionalTables(db);
    } catch { throw new Refusal('存储或工具数据表结构不兼容，请核对插件版本和备份'); }
    requireSafe(db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok', '账本完整性检查失败，请核对备份');
  } finally { db.close(); }
}

function copy(source, dest, before) {
  const fd = fs.openSync(dest, 'wx', 0o600);
  try {
    readChunks(source, before, chunk => {
      if (fs.writeSync(fd, chunk) !== chunk.length) throw new Error();
    });
  } finally { fs.closeSync(fd); }
}

// SQLite recovery deliberately stops at a broken frame and can silently show
// an older, apparently compatible ledger. Check the current WAL generation on
// the copy first (SQLite wal.c, WAL header and frame format). A checkpoint may
// leave an old generation beyond the last current commit.
function checkWal(file, size) {
  if (!size) return;
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(32);
    if (fs.readSync(fd, header) !== 32) throw new Error();
    const magic = header.readUInt32BE();
    const page = header.readUInt32BE(8);
    if (![0x377f0682, 0x377f0683].includes(magic) || header.readUInt32BE(4) !== 3007000
      || page < 512 || page > 65536 || (page & (page - 1)) || (size - 32n) % BigInt(page + 24)) throw new Error();
    const word = magic & 1 ? 'readUInt32BE' : 'readUInt32LE';
    let a = 0, b = 0;
    function update(bytes, from, to) {
      for (let i = from; i < to; i += 8) {
        a = (a + bytes[word](i) + b) >>> 0;
        b = (b + bytes[word](i + 4) + a) >>> 0;
      }
    }
    update(header, 0, 24);
    if (header.readUInt32BE(24) !== a || header.readUInt32BE(28) !== b) throw new Error();
    const frame = Buffer.alloc(page + 24);
    let committed = false;
    for (let offset = 32n; offset < size; offset += BigInt(frame.length)) {
      if (fs.readSync(fd, frame) !== frame.length) throw new Error();
      if (!frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
      update(frame, 0, 8);
      update(frame, 24, frame.length);
      if (!frame.readUInt32BE() || frame.readUInt32BE(16) !== a || frame.readUInt32BE(20) !== b) throw new Error();
      committed = frame.readUInt32BE(4) !== 0;
    }
    if (!committed) throw new Error();
  } catch { throw new Refusal('账本 WAL 不完整或存在未决写入，请先安全停机并核对备份'); }
  finally { fs.closeSync(fd); }
}

export function inspectLedger(dataDir, stageDir) {
  const main = path.join(dataDir, 'memory.db');
  const files = [main, `${main}-wal`, `${main}-shm`, `${main}-journal`];
  const before = files.map(stat);
  const [db, wal, shm, journal] = before;
  requireSafe(db?.isFile() && db.size > 0n, '未找到有效账本，请确认数据目录；更新不会初始化新库');
  requireSafe(!journal && (!shm || wal), '账本存在未决日志，请先安全停机并核对数据库');
  const verifyStable = () => requireSafe(files.every((file, i) => unchanged(before[i], stat(file))),
    '账本或 WAL 在检查期间变化，请暂停写入后重试');
  if (!wal && !stageDir) {
    // readOnly alone can create -wal / -shm even after a clean shutdown.
    // Direct immutable reads are only for offline, host-owned trees. Never
    // give SQLite a path a running bot could replace between stat and open.
    hostDirectory(dataDir);
    requireSafe(db.uid === BigInt(process.geteuid()) && !(db.mode & 0o022n), '账本需要独立的宿主私有暂存区');
    validate(main, true);
    verifyStable();
    return;
  }

  // immutable=1 would silently ignore committed WAL frames. Never ask SQLite
  // to open a live original: regenerate the SHM index only on a private copy.
  requireSafe(!wal || (wal.isFile() && (!wal.size || wal.size >= 32n)), '账本 WAL 日志异常，请检查备份');
  privateCopy(stageDir, temp => {
    checkSpace(stageDir, db.size + (wal?.size ?? 0n) * 2n + 8n * 1024n * 1024n);
    const snapshot = path.join(temp, 'memory.db');
    try {
      copy(main, snapshot, db);
      if (wal) copy(files[1], `${snapshot}-wal`, wal);
    } finally { verifyStable(); }
    if (wal) checkWal(`${snapshot}-wal`, wal.size);
    validate(snapshot, !wal);
    verifyStable();
  });
}
