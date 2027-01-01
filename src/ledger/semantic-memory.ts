/** Private evidence labels. Only recognized, complete utterances are eligible;
 * a similar word in a quotation, refusal or instruction is never enough. */
const states = {
  疲惫: ['累', '累了', '累瘫了', '累坏了', '疲惫', '疲倦', '筋疲力尽', '累得不行', '没电了', '累趴了', 'tired', 'exhausted', 'worn out', 'drained'],
  紧张: ['紧张', '紧张了', '忐忑', 'nervous', 'on edge'],
  开心: ['开心', '高兴', 'happy', 'glad'],
  难过: ['难过', '伤心', 'sad', 'upset'],
  压力大: ['压力大', '压力很大', '压力好大', 'stressed', 'stressed out'],
  忙碌: ['忙', '忙碌', '忙疯了', 'busy'],
  放松: ['放松', 'relaxed'],
  期待: ['期待', 'excited'],
} as const;
type State = keyof typeof states;
const stateNames = new Map<string, State>();
for (const entry of Object.keys(states) as State[]) for (const phrase of states[entry]) stateNames.set(phrase, entry);

const topics = new Map<string, string>(Object.entries({
  interview: '面试', 'job interview': '面试', exam: '考试', test: '考试', defense: '答辩', race: '比赛',
  competition: '比赛', speech: '演讲', presentation: '汇报', performance: '演出', 'business trip': '出差',
  trip: '旅行', 'bike ride': '骑行', 'book club': '读书会', hike: '徒步', party: '聚会', move: '搬家',
  'first day at work': '入职', graduation: '毕业典礼', launch: '发布会', training: '培训', exhibition: '展览',
  'travel plans': '旅行计划', 'project review': '项目评审',
}));
for (const name of [...topics.values()]) topics.set(name, name);

function normalized(text: string) {
  if (text.length > 240 || /[\n\r\t]/u.test(text) || text.includes('\0')) return '';
  return text.normalize('NFKC').toLowerCase().replace(/’/gu, "'").trim().replace(/\s+/gu, ' ').replace(/[。.!]+$/u, '').trim();
}

function selfState(line: string, followingActivity: boolean) {
  const english = /^i(?:'m| am| feel| am feeling|'m feeling) (?:really |very |so |quite |a (?:bit|little) )?([a-z ]+?)(?: today| right now| lately)?$/u.exec(line);
  if (english) return stateNames.get(english[1]!);
  const self = /^(?:今天|现在|最近|这两天)?我|^(?:今天|忙了一天,|忙了整天,|累瘫了$)/u.test(line);
  if (!self && !followingActivity) return;
  const phrase = line.replace(/^(?:忙了一天,|忙了整天,)?(?:今天|现在|最近|这两天)?我?(?:现在|今天|最近|这两天|此刻)?(?:感觉|觉得|心情|工作|上班|学习)?(?:整个人都|真是|真的|也)?(?:有点儿?|有些|好|很|非常|特别|挺|太)?/u, '')
    .replace(/(?:的|啊|呀|啦)?(?:,连续加班[一二三四五六七八九十两0-9]{1,2}(?:个?星期|天|周)了?)?$/u, '');
  return stateNames.get(phrase);
}

function activity(line: string) {
  // Bare labels are also used to validate the scheduler's outgoing template.
  if (topics.get(line) === line) return line;
  const match = /^(?:我)?(?:今天|明天|后天|下周[一二三四五六日天]?|周[一二三四五六日天]|这周[一二三四五六日天])?(?:上午|下午|晚上|早上|中午)?(?:我)?(?:要|得|准备|计划|打算|将|有|想)?(?:去|参加|进行|准备|一场|个|一次|有个|有一场)?([\p{Script=Han}]{2,6})(?:了|啦)?$/u.exec(line);
  if (match && topics.has(match[1]!)) return topics.get(match[1]!);
  const english = /^(?:today |tomorrow )?i(?: have|'ve got| am going to|'m going to) (?:a |an |my )?([a-z ]+?)(?: today| tomorrow| next week)?$/u.exec(line);
  if (english && topics.has(english[1]!)) return topics.get(english[1]!);
  return localActivity(line);
}

// Small local semantic fallback: require matching context and action concepts, not
// an incidental similar token. No free text, negation or third-person subject may pass.
const concepts = [
  ['面试', ['求职', '招聘', '应聘', 'job', 'hiring'], ['面谈', '面聊', '复试', '初试', 'screening', 'interview']],
  ['考试', ['期末', '期中', '资格', 'final', 'entrance'], ['测验', '笔试', '考试', 'test', 'exam']],
  ['答辩', ['论文', '毕业', 'thesis'], ['答辩', 'defense']],
  ['汇报', ['项目', '工作', '进度', 'progress'], ['汇报', '展示', 'presentation']],
  ['比赛', ['校际', '跑步', '马拉松', 'marathon'], ['竞赛', '比赛', 'race']],
] as const;

function localActivity(line: string) {
  const phrase = /^(?:我(?:今天|明天|后天|下周)?(?:要|得|准备|打算)?(?:去|参加|有个|有一场)?(?:公司的|学校的)?|i (?:have|am attending) (?:my |a |an )?)(.+?)$/u.exec(line)?.[1];
  if (!phrase) return;
  const words = phrase.replace(/ (?:tomorrow|today|next week)$/u, '').replaceAll(' ', '');
  for (const [label, contexts, actions] of concepts) {
    if (contexts.some(context => actions.some(action => words === context + action))) return label;
  }
}

// An explicit request can be stored as evidence only after a separate confirmation.
// The clock is parsed locally by the dialog; it is never supplied by a classifier.
const when = '(?:(?:今天|明天|后天|今|明|后|\\d{4}-\\d{2}-\\d{2})? *(?:上午|下午|晚上|早上|中午|晚|早)? *(?:[零〇一二两三四五六七八九十0-9]{1,3}(?:点|时)(?:半|[0-5]?\\d分?)?|\\d{1,2}:\\d{2}))';
const request = new RegExp(`^(?:请|麻烦|帮我)? *(${when}) *(?:关心(?:一下)?我|问问我|跟进(?:一下)?我)(?:的)? *([\\p{Script=Han}]{2,6}?)(?:的情况|怎么样了?)?(?:吧)?$`, 'u');
const topicFirst = new RegExp(`^(?:请|帮我)?(?:安排关心|预约关心|关心我|关心一下我)[: ]*([\\p{Script=Han}]{2,6})[, ]*(${when})(?:吧)?$`, 'u');
const enRequest = /^(?:please )?check in (?:with|on) me (?:about|after) (?:my )?([a-z ]+?) (today|tomorrow|\d{4}-\d{2}-\d{2}) at (\d{1,2}:\d{2})$/u;
const reply = new RegExp(`^(?:(好啊|好的|好呀|好|可以|行啊|行)[, ]*)?(${when}) *(关心我|问问我|跟进一下|再问问我)?(?:吧)?$`, 'u');
export function companionRequest(text: string) {
  const line = normalized(text);
  const first = request.exec(line);
  const last = topicFirst.exec(line);
  const english = enRequest.exec(line);
  if (first || last || english) {
    const topic = topics.get(first?.[2] ?? last?.[1] ?? english![1]!);
    const time = first?.[1] ?? last?.[2] ?? `${english![2]} ${english![3]}`;
    return { topic, time, needsSource: false, indirect: false };
  }
  const answer = reply.exec(line);
  if (answer && (answer[1] || answer[3])) return { topic: undefined, time: answer[2]!, needsSource: true, indirect: !answer[3] };
}

function statement(text: string) {
  const line = normalized(text);
  if (!line) return {};
  const state = selfState(line, false);
  if (state) return { state };
  const pair = /^(.+?)(?:, *| and )(.+)$/u.exec(line);
  if (!pair) return { topic: activity(line) };
  const topic = activity(pair[1]!);
  const mood = topic && selfState(pair[2]!, true);
  return topic && mood ? { topic, state: mood } : {};
}

export function explicitState(text: string) { return statement(text).state; }
export function connectionTopic(text: string) { return statement(text).topic ?? companionRequest(text)?.topic; }

export function withdrewCare(text: string) {
  return /(?:别|不用|不要|不必|无需|不想再|停止|取消|不再)(?:再|继续)?(?:主动)?(?:提醒|关心|跟进|问|提|联系|打扰|找我)|勿扰|别再说|\b(?:stop|do not|don['’]?t|no more) (?:contact(?:ing)?|messag(?:ing|e)|check(?:ing)? in|remind(?:ing|ers?)?|follow[ -]?ups?|ask(?:ing)?|disturb(?:ing)?)\b/iu.test(text);
}

export function recoveredState(text: string) {
  return /^(?:(?:我)?(?:现在|已经)?(?:好多了|好些了|恢复了|没事了|不累了|不紧张了|不难过了|不忙了|缓过来了)|i(?:'m| am| feel) (?:better|fine|okay|no longer tired|not nervous)(?: now)?)$/u.test(normalized(text));
}

export function resolvedActivity(text: string, topic: string) {
  if (/结束了|通过了|失败了|取消了|完成了|改期了|完了|考完|面完|面试结果|不用去了|不去了|已经回来|已结束|已完成|已取消|搞定了|忙完了|没通过|有结果了|结果出来了/u.test(text)
    && (text.includes(topic) || text.length <= 24)) return true;
  if (!/\b(?:done|finished|cancell?ed|passed|failed|rescheduled|postponed|called off|is over)\b/iu.test(text)) return false;
  return text.length <= 40 || [...topics].some(([key, value]) => value === topic && text.toLowerCase().includes(key));
}
