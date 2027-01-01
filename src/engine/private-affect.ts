import { readBoundary } from '../ledger/conversation-boundary.ts';
import { learnableAtomSql } from '../ledger/learning-policy.ts';
import { memoryConsentSnapshot, memoryConsentText } from '../ledger/memory-consent.ts';
import { eligibleReviewEvidenceSql } from '../ledger/review-evidence.ts';
import { directPrivateAuthor, type PersonalMemoryInput } from './personal-memory-owner.ts';

const minute = 60_000;
const day = 1440 * minute;
const maxLength = 120;
const tone = {
  gentle: '语气放轻，先回应对方说的事，不替对方定义感受，不急着出主意。',
  bright: '若仍在聊这件开心事，可以顺着这份喜悦轻快一点，不夸大、不猜原因。',
  listen: '先倾听，简短回应就好，暂不主动给建议。',
  recent: '刚聊过，自然接话就好，不必重新寒暄，也不主动翻旧事。',
  return: '隔了一阵，轻轻打个招呼就好，不追问去向，不预设亲疏。',
};
type Cue = 'gentle' | 'bright' | 'listen';

// Full clauses only: a quote, negation, task, crisis or unexplained extra clause
// must not inherit a cue from a substring. A request to listen takes priority.
function clause(text: string): Cue | undefined {
  if (/^(?:我)?(?:现在|今天|这会儿)?(?:暂时|先)?(?:不想听|不需要|不要)(?:你给的?|任何)?(?:建议|意见|解决方案|大道理)(?:了)?$/u.test(text)
    || /^(?:请你?|你)?(?:先)?(?:别|不要|不用)(?:急着|再)?(?:给我?|提|给我提)(?:任何)?(?:建议|意见)(?:了|吧)?$/u.test(text)
    || /^(?:你|请你?)?(?:先|只要)?听我说(?:说|完)?(?:就好|就行|吧)$/u.test(text)
    || /^我?只(?:是)?想(?:说说|倾诉|吐槽|(?:让你|找人|你)听我说说?)(?:一下|而已)?$/u.test(text)) return 'listen';
  const report = text.replace(/^(?:我(?:今天|现在|这会儿)?|(?:今天|现在|这会儿)我?)(?:感觉|觉得)?/u, '')
    .replace(/^(?:真的?|特别|非常|有点|有些|太|很|挺|好|超){1,2}/u, '');
  if (report === text && !text.startsWith('心情')) return;
  const feeling = report.replace(/(?:了|的)?[呀啊啦哇]?$/u, '');
  if (/^(?:难过|伤心|难受|委屈|失落|低落|不开心|心情(?:不太?好|很差|很?低落)|想哭|心累|沮丧)$/u.test(feeling)) return 'gentle';
  if (/^(?:开心|高兴|快乐|兴奋|心情很好|心情不错)$/u.test(feeling)) return 'bright';
}

function cue(raw: string): Cue | 'greeting' | 'follow' | undefined {
  if (!raw || raw.length > maxLength || /[\p{C}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const line = raw.normalize('NFKC').trim().replace(/[。.!~…]+$/u, '');
  if (/^(?:嗨|哈喽|你好|早安?|早上好|晚上好|好久不见|我(?:又)?回来[了啦]|hi|hello)[呀啊]?$/iu.test(line)
    || /^(?:你)?(?:还)?在(?:吗|不在)\?*$/u.test(line)) return 'greeting';
  if (/^(?:嗯{1,3}|谢谢(?:你)?|然后呢\??|我还想说说|我接着说|陪我聊聊(?:吧|好吗\??)?)$/u.test(line)) return 'follow';
  const parts = line.split(/[,。;!]+/u);
  if (parts.length > 3) return;
  const cues = new Set(parts.map(part => clause(part.trim())));
  if (cues.has(undefined) || (cues.has('gentle') && cues.has('bright'))) return;
  return cues.has('listen') ? 'listen' : cues.has('gentle') ? 'gentle' : 'bright';
}

interface Source { seq: number; text: string; at: number; checkText: string }

// Select the immediately preceding input *before* checking eligibility. An
// intervening withdrawal, unknown persona or correction must not revive an
// older cue. Only the exact current atom can use the in-flight processing hold.
function source(input: PersonalMemoryInput, author: string, before?: number) {
  const { db, cognitive, impulse, personaContext, now } = input;
  const { scopeKey, network, adapterId, receivedAt } = impulse;
  const { personaId, memoryMode } = personaContext;
  const wall = cognitive.privacy.clause({ scopeKey, network, chatType: 'private', now }, 'a', { personaContext });
  const current = before === undefined;
  return db.prepare<unknown[], Source>(`WITH candidate AS MATERIALIZED (
      SELECT a.seq FROM atoms a WHERE a.scope_key=? AND a.visibility='private' AND a.persona_id IS ?
        AND a.author_id=? AND a.adapter_id=? AND a.is_active=1 AND a.kind='utterance' AND (${wall.sql})
        AND ${current ? 'a.id=? AND a.message_id=? AND a.created_at=?' : 'a.seq<?'}
      ORDER BY a.seq DESC LIMIT 1)
    SELECT a.seq, a.content AS text, a.created_at AS at, ${memoryConsentText('a')} AS checkText
    FROM candidate c CROSS JOIN atoms a ON a.seq=c.seq
    WHERE a.created_at BETWEEN ? AND ? AND length(trim(a.message_id))>0 AND a.media_sha256 IS NULL
      AND a.enriched_text IS NULL AND length(a.content) BETWEEN 1 AND ${maxLength} AND instr(a.content,char(0))=0
      AND ${learnableAtomSql('a', current ? 'current' : undefined)} AND ${eligibleReviewEvidenceSql('a')}
      AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.origin')='inbound'
        AND json_extract(a.meta,'$.impulseId')=a.id
        AND NOT EXISTS (SELECT 1 FROM json_each(a.meta) field WHERE field.key NOT IN
          ('origin','impulseId','modelUse','sessionOnly','turnPersona'))
        AND ${current ? "json_extract(a.meta,'$.modelUse')='pending' AND json_type(a.meta,'$.turnPersona') IS NULL"
          : "json_extract(a.meta,'$.turnPersona')=?"} END`)
    .get(scopeKey, memoryMode === 'persona' ? personaId : null, author, adapterId, ...wall.params,
      ...(current ? [impulse.id, impulse.messageId, receivedAt] : [before]), Math.max(0, now - 30 * day), receivedAt,
      ...(current ? [] : [personaId]));
}

/** Optional wording only. No stored affect, model call, permission or action. */
export function privateAffectHint(input: PersonalMemoryInput): string | undefined {
  try {
    const { db, cognitive, event, impulse, personaContext, now } = input;
    const author = directPrivateAuthor(input);
    if (!author || author === 'unknown' || cognitive.longTermMode !== 'full'
      || !/^(?:onebot|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/u.test(event.platform)
      || !event.messageId?.trim() || event.messageId !== impulse.messageId || !impulse.id.trim()
      || !Number.isSafeInteger(impulse.receivedAt) || impulse.receivedAt > now || now - impulse.receivedAt >= 15 * minute
      || Object.keys(impulse.meta ?? {}).some(key => key !== 'origin')) return;
    const signal = cue(impulse.text);
    if (!signal) return;
    const { restricted } = memoryConsentSnapshot(db, impulse.scopeKey);
    const current = source(input, author);
    if (!current || current.text !== impulse.text || restricted(current.checkText)) return;
    const boundary = readBoundary(db, impulse, personaContext);
    if (boundary && (current.seq <= boundary.floorSeq || boundary.excludedSeqs.includes(current.seq))) return;
    let hint: string | undefined;
    if (signal === 'greeting' || signal === 'follow') {
      if (boundary) return;
      const previous = source(input, author, current.seq);
      if (!previous || !Number.isSafeInteger(previous.at) || restricted(previous.checkText)) return;
      const last = cue(previous.text);
      if (!last && !/^(?:晚安|再见|拜拜|明天见|回头聊|下次聊|先这样|我先去忙了|我先去吃饭了)[。！!~]?[ ]*$/u.test(previous.text)) return;
      const age = now - previous.at;
      if (age < 15 * minute) hint = !last || last === 'greeting' || last === 'follow' ? tone.recent : tone[last];
      else if (age >= 7 * day && signal === 'greeting') hint = tone.return;
    } else hint = tone[signal];
    if (hint && !restricted(hint)) return hint;
  } catch {
    // Missing authorization or storage is never evidence. Ordinary chat continues.
  }
}
