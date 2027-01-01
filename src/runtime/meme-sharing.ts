import { createHash } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import type { MediaAsset, PrivacyWall, StorageService } from '../contracts.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';

// A second metadata row points at the same immutable bytes. Never rewrite the
// source address. A withdrawn revision prevents reusing an old publish form.
export const SHARING_DDL = `CREATE TABLE media_meme_shares (
  source_seq INTEGER PRIMARY KEY REFERENCES media_assets(seq) ON DELETE RESTRICT,
  public_seq INTEGER UNIQUE REFERENCES media_assets(seq),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>0),
  fingerprint TEXT,
  CHECK ((public_seq IS NULL AND fingerprint IS NULL) OR
    (public_seq IS NOT NULL AND public_seq<>source_seq AND fingerprint IS NOT NULL AND length(fingerprint)=64))
)`;

export function installMemeSharing(storage: StorageService) {
  storage.ensureSchema('media-runtime', 1, ['media_meme_shares'], [SHARING_DDL]);
  const ddl = storage.db.prepare("SELECT sql FROM sqlite_schema WHERE name='media_meme_shares' AND type='table'").pluck().get();
  if (ddl !== SHARING_DDL) throw new Error('表情共享结构不完整，已停止装配');
}

export interface SharingStatus {
  state: 'local' | 'candidate' | 'shared' | 'public';
  reason: string;
  version: string;
  canPublish: boolean;
  canWithdraw: boolean;
}

export class SharedCopyConflict extends Error {
  static readonly duplicate = '公共库已有这张图的群共享副本。请先撤回共享，再单独上传或导入为独立公共素材。';

  constructor(message = '共享副本只读，请先撤回共享并在原群编辑。') {
    super(message);
  }
}

interface Grant { source_seq: number; public_seq: number | null; revision: number; fingerprint: string | null }
interface Projection { caption: string; moodTags: string[] }
const approvedTags = new Set(['开心', '哈哈', '哈哈哈', '笑哭', '搞笑', '大笑', '爆笑', '疑惑', '问号', '震惊', '惊讶', '生气', '难过',
  '捂脸', '害羞', '无语', '尴尬', '吃瓜', '围观', '庆祝', '鼓掌', '点赞', '感谢', '比心', '可爱', '卖萌', '委屈', '困', '摸鱼', '猫咪', '狗狗']);
const risk = /截图|截屏|聊天记录|头像|人像|真人|实拍|自拍|合[影照]|照片|肖像|真实人物|人脸|证件|二维码|水印|签名|账号|号码|昵称|地址|群友|群内|本群|群聊|私聊|群专属|群梗|内部梗|群成员|电话|文档|邮箱|身份证|自制|定制|专用|私人|隐私|个人信息|校服|工牌|未成年|儿童|小孩|政治|色情|裸露|敏感|疑似|模糊|不确定|看不清|无法判断|(?:https?:|www\.)|[@#<>]|\d{3}|\p{Cf}|screenshot|screen ?cap|selfie|photo|portrait|real person|private|custom|watermark|qr code|group chat/iu;
const standard = /^(?:哈哈+|笑死(?:我了)?|收到|好耶|好吧|晚安|早安|谢谢|感谢|加油|可以|好的|无语|吃瓜|点赞|厉害|什么|啊|行|ok|lol|wow|thanks|no|yes|[?!.]+)[?!.。~]*$/iu;

/** Classification is a veto or a suggestion, never consent. Only a bounded
 * generic label and known emotions can be copied into the public search index. */
export function genericMeme(asset: MediaAsset): Projection | undefined {
  const scope = parseScopeKey(asset.scopeKey);
  if (scope?.chatType !== 'group' || scope.network === 'persona' || asset.visibility !== 'group_shared') return;
  if (asset.kind !== 'image' || asset.role !== 'meme' || asset.reviewStatus !== 'approved'
    || asset.isMeme !== true || !Number.isFinite(asset.memeConfidence) || asset.memeConfidence! < 0.9 || asset.memeConfidence! > 1
    || asset.transcript || !asset.caption?.trim() || asset.caption.length > 500 || asset.moodTags.length > 12
    || (asset.enrichedText?.length ?? 0) > 4096 || !asset.moodTags.every(tag => typeof tag === 'string' && tag.length <= 32)) return;
  const caption = asset.caption.normalize('NFKC');
  const ocr = asset.ocrText?.normalize('NFKC').trim();
  if (ocr && (ocr.length > 16 || !standard.test(ocr))) return;
  const content = [caption, asset.enrichedText, ...asset.moodTags].join('\n').normalize('NFKC');
  if (risk.test(content) || (asset.enrichedText?.includes('OCR:') && !ocr)) return;
  const subject = /猫咪|猫猫|小猫|橘猫|喵星人|表情猫|猫脸|\b(?:cat|kitten)\b/iu.test(caption) ? '猫咪'
    : /狗狗|小狗|柴犬|狗头|汪星人|\b(?:dog|puppy|doge)\b/iu.test(caption) ? '狗狗'
    : /动漫|二次元|动画角色|卡通|漫画|emoji|cartoon|anime/iu.test(caption) ? '卡通'
    : /通用(?:网络)?(?:梗图|表情|反应图)|经典网络(?:梗图|表情)|网络流行表情|reaction meme/iu.test(caption) ? '网络' : undefined;
  if (!subject) return;
  const moodTags = [...new Set(asset.moodTags.filter(tag => approvedTags.has(tag)))];
  return { caption: `${subject}表情包`, moodTags };
}

function digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function stamp(asset: MediaAsset) {
  const { lastAccessAt: _access, ...stable } = asset;
  return digest(stable);
}

interface Storage {
  db: Database;
  privacy: PrivacyWall;
  enabled: boolean;
  source(seq: number): MediaAsset | undefined;
  publish(asset: MediaAsset, projection: Projection): number;
  remove(seq: number): void;
}

/** All reads addressed by seq, not just hash: the same bytes may occur in
 * multiple groups, a private chat and an independently uploaded public entry. */
export function createMemeSharing({ db, privacy, enabled, source, publish, remove }: Storage) {
  const available = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='media_meme_shares'").get();
  const bySource = available ? db.prepare<[number], Grant>('SELECT * FROM media_meme_shares WHERE source_seq=?') : undefined;
  const byCopy = available ? db.prepare<[number], Grant>('SELECT * FROM media_meme_shares WHERE public_seq=?') : undefined;
  const global = db.prepare<[string], number>("SELECT seq FROM media_assets WHERE sha256=? AND scope_key='global'").pluck();
  function eligible(asset: MediaAsset) {
    const scope = parseScopeKey(asset.scopeKey);
    if (!scope || scope.chatType !== 'group' || scope.network === 'persona' || asset.visibility !== 'group_shared') return;
    const projection = genericMeme(asset);
    if (!projection) return;
    if (asset.sourceAtomId) {
      const wall = privacy.clause({ ...scope, scopeKey: asset.scopeKey }, 'a');
      const row = db.prepare<unknown[], { author: string; text: string }>(`SELECT a.author_id AS author, a.content AS text FROM atoms a
        WHERE a.id=? AND a.kind='utterance' AND a.scope_key=? AND a.visibility='group_shared' AND a.persona_id IS NULL
        AND a.is_active=1 AND (${wall.sql}) AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}
        AND json_extract(a.meta,'$.origin')='inbound' AND (a.media_sha256=? OR EXISTS (
          SELECT 1 FROM json_each(a.meta,'$.inboundMediaShas') WHERE value=?))`)
        .get(asset.sourceAtomId, asset.scopeKey, ...wall.params, asset.sha256, asset.sha256);
      if (!row?.author || risk.test(row.text.normalize('NFKC'))) return;
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='social_member_boundaries'").get()
        && db.prepare('SELECT 1 FROM social_member_boundaries WHERE scope_key=? AND user_id=?').get(asset.scopeKey, row.author)) return;
    }
    return projection;
  }
  function active(grant: Grant) {
    if (!grant.public_seq || !Number.isSafeInteger(grant.revision) || grant.revision < 1) return false;
    const original = source(grant.source_seq), copy = source(grant.public_seq);
    return !!original && !!copy && String(copy.scopeKey) === 'global' && copy.visibility === 'public'
      && original.sha256 === copy.sha256 && !!eligible(original) && digest([stamp(original), stamp(copy)]) === grant.fingerprint;
  }
  function describe(seq: number, asset: MediaAsset): SharingStatus {
    const published = byCopy?.get(seq);
    const grant = published ?? bySource?.get(seq);
    const version = digest([seq, stamp(asset), grant?.revision ?? 0, grant?.public_seq ?? null]);
    const base = { version, canPublish: false, canWithdraw: false };
    if (grant?.public_seq) return { ...base, state: 'shared', canWithdraw: true, reason: active(grant)
      ? '已共享到公共表情库，其他群可用；不用于私聊。' : '来源已不可用，已停止跨群使用。请撤回共享。' };
    if (String(asset.scopeKey) === 'global') return { ...base, state: 'public', reason: asset.sourceAtomId
      ? '历史来源未获独立共享许可，不供其他会话调用。' : '公共库独立素材，仍需通过表情审核。' };
    const local = (reason: string): SharingStatus => ({ ...base, state: 'local', reason });
    if (parseScopeKey(asset.scopeKey)?.chatType !== 'group') return local('私聊素材只留在原会话，不能跨群共享。');
    if (!available || !enabled) return local('当前未启用表情共享。');
    if (asset.role !== 'meme' || asset.reviewStatus !== 'approved') return local('仅已审核通过的群表情可以申请共享。');
    if (global.get(asset.sha256)) return local('公共库已有相同图片，本群记录仍独立保留。');
    // Do not probe another persona partition to diagnose a missing source.
    if (!eligible(asset)) return local(asset.sourceAtomId && genericMeme(asset)
      ? '无法在本群共享记忆中核实可用来源。独立记忆人格收到的群图仅限本群，不参与跨群共享。'
      : '不符合通用表情条件，或无法核实来源；仅本群使用。');
    return { ...base, state: 'candidate', canPublish: true, reason: '通用表情候选。请核对原图和共享许可，确认前仅本群可用。' };
  }
  function withdraw(grant: Grant) {
    if (!grant.public_seq || !db.inTransaction) throw new Error('无有效共享记录');
    const original = source(grant.source_seq), copy = source(grant.public_seq);
    if (!original || !copy || original.sha256 !== copy.sha256 || String(copy.scopeKey) !== 'global') throw new Error('共享元数据不一致');
    db.prepare('UPDATE media_meme_shares SET public_seq=NULL,fingerprint=NULL,revision=revision+1 WHERE source_seq=?').run(grant.source_seq);
    remove(grant.public_seq);
  }
  function change(seq: number, action: 'publish' | 'withdraw', version: string) {
    return db.transaction(() => {
      const asset = source(seq);
      if (!asset || !available) throw new Error('素材或共享服务不可用');
      const status = describe(seq, asset);
      if (status.version !== version) throw new Error('素材已变化，请刷新后重新核对');
      if (action === 'withdraw' && status.canWithdraw) {
        const grant = byCopy?.get(seq) ?? bySource?.get(seq);
        if (!grant) throw new Error('共享已变化，请刷新');
        withdraw(grant);
        return { sourceSeq: grant.source_seq, copySeq: undefined };
      }
      const projection = action === 'publish' && status.canPublish && eligible(asset);
      if (!projection) throw new Error('当前素材不符合共享条件');
      const copy = publish(asset, projection);
      db.prepare(`INSERT INTO media_meme_shares(source_seq,public_seq,revision,fingerprint) VALUES(?,?,1,?)
        ON CONFLICT(source_seq) DO UPDATE SET public_seq=excluded.public_seq,revision=revision+1,fingerprint=excluded.fingerprint`)
        .run(seq, copy, digest([stamp(asset), stamp(source(copy)!)]));
      return { sourceSeq: seq, copySeq: copy };
    }).immediate();
  }
  function beforeEdit(seq: number) {
    if (byCopy?.get(seq)) throw new SharedCopyConflict();
    const grant = bySource?.get(seq);
    if (grant?.public_seq) withdraw(grant);
    else if (bySource && (grant || source(seq)?.role === 'meme')) {
      db.prepare(`INSERT INTO media_meme_shares(source_seq,revision) VALUES(?,1)
        ON CONFLICT(source_seq) DO UPDATE SET revision=revision+1`).run(seq);
    }
  }
  function beforePrune(seq: number) {
    if (bySource) db.prepare('DELETE FROM media_meme_shares WHERE source_seq=? AND public_seq IS NULL').run(seq);
  }
  function readable(seq: number, scopeKey: string): boolean {
    const grant = byCopy?.get(seq);
    if (!grant) return true;
    return (scopeKey === 'global' || parseScopeKey(scopeKey)?.chatType === 'group') && active(grant);
  }
  return { describe, change, beforeEdit, beforePrune, readable, isCopy: (seq: number) => !!byCopy?.get(seq) };
}
