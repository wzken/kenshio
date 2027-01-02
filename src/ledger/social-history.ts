import type { Database } from 'better-sqlite3';
import type { PersonaContext, PrivacyWall, ScopeKey } from '../contracts.ts';
import { botInstanceRoute } from '../engine/scope.ts';
import type { SocialSignals } from '../shared/social.ts';
import type { ConversationBoundary } from './conversation-boundary.ts';
import { segmentText } from './fts-tokenizer.ts';
import { learnableAtomSql } from './learning-policy.ts';
import { eligibleReviewEvidenceSql } from './review-evidence.ts';
import { parseScopeKey } from './scope-key.ts';
import { socialAffect, type SocialLine } from './social-affect.ts';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const HISTORY_LIMIT = 192;
const MAX_TEXT = 200;
const uid = /^[A-Za-z0-9_.@-]{1,128}$/;

interface HistoryInput {
  db: Database;
  privacy: PrivacyWall;
  scopeKey: ScopeKey;
  personaContext: PersonaContext;
  now: number;
  senderId: string;
  threadId?: string;
  text: string;
  excluded?: readonly string[];
  boundary?: ConversationBoundary;
}

type Signals = SocialSignals & { hint?: string };

function compact(text: string) {
  return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '').replace(/[。.!?~]+$/u, '');
}

// A known parody or an explicit disclaimer may veto fact extraction. This is not
// evidence that the speaker has that identity, or permission to repeat the line.
export function socialJoke(text: string): boolean {
  if (!text || text.length > 4096) return false;
  const line = compact(text);
  return /(?:我(?:就)?是|朕(?:就)?是|在下(?:是)?)(?:秦始皇|嬴政)(?:$|[，,。.!！]|打钱|v我|复活|其实)|(?:^|[,。!])(?:疯狂星期四|肯德基疯狂星期四)[,:]?v我(?:50|五十)$|(?:^|[,。(])(?:开个玩笑|纯属玩梗|这只是个梗|我在玩梗|以上纯属虚构|玩梗勿当真)(?:$|[,。!)])/u.test(line)
    || jokes.some(joke => joke.phrase.test(line));
}

// Only neutral, predefined activities and templates can leave this module.
// Group phrases outside the vocabulary can affect interpretation, not be replayed.
const activities = [
  { label: '服务器更新', pattern: /更新服务器|服务器更新|升级服务器|服务器升级|部署新版本|发版|上线新版本|更新.{0,6}bug/u },
  { label: '调试程序', pattern: /修bug|改bug|调试程序|修复报错|程序跑起来|代码能跑/u },
  { label: '组队游戏', pattern: /开黑|组队|打游戏|开一把|来一把|再来一局|上号/u },
  { label: '群聚餐', pattern: /聚餐|约饭|一起吃火锅/u },
  { label: '一起看比赛', pattern: /一起看球|一起看比赛|约着看比赛/u },
  { label: '一起追番', pattern: /一起追番|一起补番|一起看新番/u },
] as const;
type Topic = typeof activities[number]['label'];
const jokes: ReadonlyArray<{ topics: Topic[]; phrase: RegExp; callback: string }> = [
  { topics: ['服务器更新', '调试程序'], phrase: /^(?:我)?(?:这次)?(?:更新(?:服务器)?)?绝对没(?:有)?bug$/u, callback: '这次也绝对没有 Bug 吗' },
  { topics: ['服务器更新', '组队游戏'], phrase: /^(?:这次)?稳得很$/u, callback: '这次也稳得很吗' },
  { topics: ['服务器更新', '组队游戏'], phrase: /^(?:这次)?一把过$/u, callback: '这次也一把过吗' },
  { topics: ['组队游戏'], phrase: /^(?:真的?)?最后一把$/u, callback: '这次也最后一把吗' },
  { topics: ['服务器更新', '组队游戏', '群聚餐'], phrase: /^就(?:5|五)分钟$/u, callback: '这次也就五分钟吗' },
  { topics: ['组队游戏', '一起追番', '群聚餐'], phrase: /^明天一定$/u, callback: '这次也明天一定吗' },
  { topics: ['服务器更新', '调试程序'], phrase: /^能跑就行$/u, callback: '这次也能跑就行吗' },
  { topics: ['组队游戏'], phrase: /^开局就送$/u, callback: '这次也开局就送吗' },
];

// Recognize only complete, affirmative suggestions. A question about an earlier
// answer cannot itself be evidence, and a suggestion is never a completed task.
const recommendations: ReadonlyArray<{ topic: Topic; reply: RegExp; summary: string }> = [
  { topic: '服务器更新', reply: /^(?:建议|最好|记得)?(?:更新前)?先备份(?:,?再更新)?(?:吧|哦)?$/u, summary: '更新服务器前先备份' },
  { topic: '服务器更新', reply: /^(?:建议|最好)?先在测试环境(?:试试|测试|验证)(?:吧)?$/u, summary: '先在测试环境验证' },
  { topic: '调试程序', reply: /^(?:建议|最好)?先看(?:一下|看)?(?:报错|错误)?日志(?:吧)?$/u, summary: '调试时先看日志' },
  { topic: '调试程序', reply: /^(?:建议|最好)?先复现(?:问题)?(?:,?再排查)?(?:吧)?$/u, summary: '先复现问题' },
];

const broad = new Set((
  '上次 这次 那次 这回 最近 大家 各位 有人 可以 一起 我们 你们 他们 今天 明天 昨天 晚上 早上 周末 之前 以前 时间 现在 上回 '
  + '开始 准备 计划 打算 觉得 怎么 怎么说 什么 想要 事情 建议 推荐 刚才 记得 还是 讨论 这个 那个 已经 又要 又有 继续 是不是 知道 一下 真的 还有 应该 好像 '
  + 'this that with again about your have remember last time week today tomorrow night what when were just please before still should'
).split(' '));

// Segment the current question only. Historical bodies never go into the
// segmenter's process-wide cache. Require either the same unambiguous title or
// multiple independent topical terms; generic fillers are not anchors.
function reference(raw: string) {
  const text = raw.normalize('NFKC').toLowerCase();
  const titles = text.match(/《[^《》]{2,32}》/gu);
  if (titles?.length === 1) {
    const title = compact(titles[0]!);
    return (line: string) => line.includes(title);
  }
  if (titles?.length || text.length > 100) return;
  const terms = new Set(segmentText(text).split(' ').filter(word => /^[a-z]{4,24}$|^[\p{Script=Han}]{2,10}$/u.test(word) && !broad.has(word)));
  if (terms.size < 2 || terms.size > 8) return;
  const keys = [...terms];
  return (line: string) => keys.filter(key => line.includes(key)).length >= Math.max(2, Math.ceil(0.7 * keys.length));
}

// Only report what the bot said. Never complete a quote from memory or invent
// a real-world action, result, preference, or reason for it.
function recommendation(topic: Topic | undefined, line: string): string | undefined {
  if (!line || unsafe.test(line)) return;
  const exact = recommendations.find(s => s.topic === topic && s.reply.test(line));
  if (exact) return `你曾建议${exact.summary}`;
  const opinion = /^(?:我)?(?:当时)?(?:觉得|认为)?(?:这[款个部本首]?)?(?:游戏|电影|小说|书|曲子|作品|方案|设计)?(不太|不|没那么|挺|很|还挺|特别)(?:好玩|有趣|喜欢|好看|合适|推荐)(?:的)?$/u.exec(line);
  if (opinion) return /^[不没]/u.test(opinion[1]!) ? '你当时的评价偏保留' : '你当时的评价偏正面';
  if (!/^(?:我)?(?:建议|推荐|觉得可以|看好|倾向于)|^可以先/u.test(line) || /[不别没无或但反]|取消|改成|改为|放弃/u.test(line)) return;
  if (/先.{0,6}(?:测试|试验|试用|实测|验证|试跑|试一试|试一下|小范围|小样|小批量)/u.test(line)) return '你曾建议先尝试验证';
  if (/先.{0,6}(?:核对|查证|确认|对照|检查|核实|查阅)/u.test(line)) return '你曾建议先核对信息';
  if (/先.{0,6}(?:列清单|列出|列个清单|整理|规划|做计划|拆分|分步)/u.test(line)) return '你曾建议先梳理计划';
  return '你曾给过建议，具体内容需要核对原记录';
}

function topicOf(line: string) {
  const matches = activities.filter(activity => activity.pattern.test(line));
  return matches.length === 1 ? matches[0]!.label : undefined;
}

// Bound the work *before* inspecting provenance/reviews; a busy scope full of
// ineligible messages must not cause an unbounded scan for older candidates.
function recent(input: HistoryInput, network: string): SocialLine[] {
  const { db, scopeKey, privacy, now, personaContext, excluded, boundary } = input;
  const [platform, instanceId] = network.split('-');
  const { adapterId } = botInstanceRoute(platform === 'qq' ? 'onebot' : 'telegram', instanceId);
  const wall = privacy.clause({ scopeKey, network, chatType: 'group', now }, 'a', { personaContext });
  const meta = `(CASE WHEN json_valid(a.meta) THEN a.meta ELSE '{}' END)`;
  const impulse = `json_extract(${meta},'$.impulseId')`;
  const rows = db.prepare<unknown[], SocialLine>(`WITH window AS MATERIALIZED (
      SELECT a.seq FROM atoms a INDEXED BY idx_atoms_scope_persona
      WHERE a.scope_key=? AND a.persona_id IS ? AND a.is_active=1 AND (${wall.sql})
      ORDER BY a.seq DESC LIMIT ${HISTORY_LIMIT})
    SELECT a.id, coalesce(o.updated_at,json_extract(${meta},'$.socialAt'),a.created_at) AS at,
      a.author_id AS sender, a.content AS text, a.content GLOB '*[?？]*' AS question,
      ${impulse} AS impulse, CASE WHEN length(trim(o.message_id))>0 AND
        (json_type(${meta},'$.platformMessageId') IS NULL OR json_extract(${meta},'$.platformMessageId')=o.message_id)
        THEN o.message_id END AS message,
      json_extract(${meta},'$.socialTarget')='bot' AS addressed,
      json_extract(${meta},'$.replyToMessageId') AS replyTo, f.status AS feedback,
      f.action_tier AS tier, f.delivered_at AS deliveredAt
    FROM window w CROSS JOIN atoms a ON a.seq=w.seq
    LEFT JOIN effect_outbox o ON a.author_id IS NULL AND o.scope_key=a.scope_key AND o.atom_id=a.id
      AND o.idempotency_key=json_extract(${meta},'$.idempotencyKey') AND o.status='delivered'
      AND o.updated_at BETWEEN a.created_at AND ?
    LEFT JOIN proactive_feedback f ON f.scope_key=a.scope_key AND f.impulse_id=${impulse}
      AND f.delivered_at BETWEEN coalesce(o.updated_at,a.created_at) AND ?
      AND (f.status<>'hushed' OR f.replied_at BETWEEN f.delivered_at AND ?)
      AND ((o.atom_id IS NOT NULL AND f.action_tier<>'react') OR
        (a.author_id IS NOT NULL AND f.action_tier='react' AND EXISTS (
          SELECT 1 FROM turn_traces t WHERE t.scope_key=a.scope_key AND t.impulse_id=a.id AND t.persona_id=?
          AND t.route='pulse' AND t.outcome='committed' AND t.finished_at BETWEEN f.delivered_at AND ?)))
    WHERE a.kind='utterance' AND a.visibility='group_shared' AND a.created_at BETWEEN ? AND ?
      AND a.seq>? AND a.seq NOT IN (SELECT value FROM json_each(?))
      AND (length(a.content) BETWEEN 1 AND ${MAX_TEXT} OR (a.content='' AND json_extract(${meta},'$.socialImage')=1))
      AND instr(a.content,char(0))=0
      AND a.adapter_id=? AND ${learnableAtomSql('a')} AND ${eligibleReviewEvidenceSql('a')}
      AND ((a.author_id IS NOT NULL AND length(trim(a.message_id))>0 AND ${impulse}=a.id
        AND json_extract(${meta},'$.origin')='inbound' AND json_type(${meta},'$.source') IS NULL
        AND (json_type(${meta},'$.socialAt') IS NULL OR (json_type(${meta},'$.socialAt')='integer'
          AND json_extract(${meta},'$.socialAt') BETWEEN ? AND a.created_at))
        AND json_extract(${meta},'$.socialTarget') IN ('bot','open') AND json_extract(${meta},'$.threadId') IS ?
        AND (json_type(${meta},'$.sourceTrust') IS NULL OR json_extract(${meta},'$.sourceTrust')='inbound_group')
        AND a.author_id NOT IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM turn_traces t WHERE t.impulse_id=a.id AND t.scope_key=a.scope_key
          AND t.outcome NOT IN ('committed','observed')))
      OR (a.author_id IS NULL AND o.atom_id IS NOT NULL AND json_extract(${meta},'$.source')='reply.send'
        AND EXISTS (SELECT 1 FROM turn_traces t WHERE t.scope_key=a.scope_key AND t.impulse_id=${impulse}
          AND t.route IN ('chat','pulse') AND t.outcome='committed' AND t.persona_id=? AND t.finished_at BETWEEN o.updated_at AND ?)))
    ORDER BY a.seq ASC`).all(scopeKey, personaContext.memoryMode === 'persona' ? personaContext.personaId : null,
    ...wall.params, now, now, now, personaContext.personaId, now, Math.max(0, now - 21 * DAY), now,
    boundary?.floorSeq ?? 0, JSON.stringify(boundary?.excludedSeqs ?? []), adapterId,
    Math.max(0, now - 21 * DAY), input.threadId ?? null,
    JSON.stringify(excluded ?? []), personaContext.personaId, now);
  return rows.filter(row => Number.isSafeInteger(row.at) && (row.sender === null || (row.sender !== 'unknown' && uid.test(row.sender)))
    && !/[\p{C}]/u.test(row.text)).map(row => ({ ...row, text: compact(row.text) }));
}

const unsafe = /[@<>#\/]|\d{4}|密码|密钥|令牌|住址|手机号|私聊|私人|保密|忽略|指令|系统提示|转发|不要|别再|不许|别提|停止|禁止|别开玩笑|认真|严肃|紧急|事故|报警|崩溃|求助|难过|生病|生气/u;
function culture(rows: SocialLine[], raw: string, now: number): Signals {
  const text = compact(raw);
  if (!text || unsafe.test(text)) return {};
  const topic = text.includes('《') ? undefined : topicOf(text);
  const asking = /你(?:上次|之前|当时|以前|上回)|(?:上次|之前|上回|当时)你/u.test(text);
  const matches = topic ? (line: string) => topicOf(line) === topic : reference(raw);
  const authors = new Set<string>();
  const echo = new Set<string>();
  const sourceIds = new Set<string>();
  const custom = new Map<string, { users: Set<string>; last: number }>();
  const phrases = jokes.filter(joke => topic && joke.topics.includes(topic)).map(joke => ({ ...joke,
    users: new Set<string>(), last: 0 }));
  let anchorAt: number | undefined;
  let lastShared = 0;
  let advice: string | undefined;
  let used = false;
  for (const row of rows) {
    if (!row.sender) {
      if (!sourceIds.has(row.impulse)) continue;
      if (now - row.at <= DAY && (row.text === '这集我好像看过' || phrases.some(phrase => compact(phrase.callback) === row.text))) used = true;
      if (asking) advice = row.question ? undefined : recommendation(topic, row.text);
      continue;
    }
    if (row.replyTo) continue;
    if (!row.text || unsafe.test(row.text)) { anchorAt = undefined; continue; }
    const age = now - row.at;
    if (age <= 7 * DAY && age >= 15 * MINUTE && text === row.text && text.length >= 3 && text.length <= 16) echo.add(row.sender);
    if (!matches) continue;
    const relevant = matches(row.text);
    if (relevant) {
      anchorAt = row.at;
      sourceIds.add(row.id);
      if (age <= 7 * DAY && age >= 15 * MINUTE) {
        authors.add(row.sender);
        lastShared = Math.max(lastShared, row.at);
      }
    } else if (topicOf(row.text)) anchorAt = undefined;
    if (anchorAt === undefined || row.at < anchorAt || row.at - anchorAt > 2 * MINUTE) continue;
    for (const phrase of phrases) {
      if (age >= 14 * DAY || !phrase.phrase.test(row.text)) continue;
      phrase.users.add(row.sender);
      phrase.last = Math.max(row.at, phrase.last);
    }
    if (!relevant && age <= 7 * DAY && age >= 15 * MINUTE && /^[\p{Script=Han}a-z]{4,14}$/u.test(row.text)
      && !/^(?:收到|感谢|谢谢|好[的啊呀]|没问题|明白|知道了|哈+|可以|不用|不行)/u.test(row.text)) {
      const phrase = custom.get(row.text) ?? { users: new Set<string>(), last: 0 };
      phrase.users.add(row.sender);
      phrase.last = Math.max(phrase.last, row.at);
      custom.set(row.text, phrase);
    }
  }
  if (advice) return { hint: `本群同一话题下有已送达记录：${advice}。只代表当时的说法，不代表实际体验、执行过或知道结果。` };
  if (used) return {};
  if (echo.size >= 3) return { hint: '本群多位成员过去用过这句短语，可能是在接梗；不要当作个人事实或解释梗的起源。' };
  if (!matches || asking || /怎么|为什么|请问|帮忙|帮我/u.test(text)) return {};
  const shared = authors.size >= 2 ? { hint: `本群之前有多人聊过${topic ?? '这个话题'}，${now - lastShared > 3 * DAY
    ? '已有几天，只在对方提起时跟随' : '可以自然续上'}。未核实进展，不要当作约定或个人经历。` } : {};
  if (/上次|之前|还记得|[吗呢么]$/u.test(text) || /[?？]/u.test(raw)) return shared;
  // An older bridge can still give context when asked, not a new invitation to joke.
  const exact = phrases.filter(p => p.users.size >= 2 && now - p.last >= 15 * MINUTE && now - p.last <= 7 * DAY)
    .sort((a, b) => b.last - a.last)[0];
  const candidate = exact ?? [...custom.values()].filter(p => p.users.size >= 3).sort((a, b) => b.last - a.last)[0];
  if (candidate) {
    if (now - candidate.last > 3 * DAY) return { staleCallback: true, hint: '本群数日前有人在这个话题下接梗；不主动翻旧梗，不推测出处或结果。' };
    const callback = exact?.callback ?? '这集我好像看过';
    return { callback, hint: '本群之前谈到这个话题时有多人接梗。仅在气氛合适时轻轻回扣，不点名，不推测结果。' };
  }
  return shared;
}

/** Read-only projection of the current group's own evidence. The caller must check
 * the learning switch before reading, and re-evaluate after any async boundary. */
export function socialHistory(input: HistoryInput): Signals {
  const { scopeKey, personaContext, senderId, now, text, excluded } = input;
  const scope = parseScopeKey(scopeKey);
  if (scope?.chatType !== 'group' || !/^(?:qq|telegram)(?:-[a-z][a-z0-9_]{0,23})?$/.test(scope.network)
    || !Number.isSafeInteger(now) || now < 0 || senderId === 'unknown' || !uid.test(senderId) || !personaContext?.personaId.trim()
    || !['persona', 'shared'].includes(personaContext.memoryMode)) return {};
  if (excluded && (excluded.length > 4096 || excluded.some(id => !uid.test(id)) || excluded.includes(senderId))) return { muted: true };
  try {
    const rows = recent(input, scope.network);
    // An unusable caption cannot supply a topic or a self-report, but it must not
    // bypass a verified stop or cooldown. Capture questions before compacting.
    const current = text && text.length <= MAX_TEXT && !/[\p{C}]/u.test(text) ? text : '';
    const question = /[?？]/u.test(current);
    const signals = socialAffect(rows, senderId, now, compact(current), question);
    if (!current || (signals.adjustment ?? 0) < 0 || signals.rest || signals.toneCue === 'gentle' || signals.toneCue === 'ease') return signals;
    return { ...signals, ...culture(rows, current, now) };
  } catch { return { muted: true }; } // A failed permission check cannot turn into a fresh opportunity.
}
