import type { SceneLine, SocialAction, SocialDecision, SocialInput, SocialProfile, SocialScene, SocialSignals } from './social.ts';
import { matchesInterest } from './social-profile.ts';
import { isTaskText } from './social-task.ts';

// Only these exact strings can leave the local predictor as text. A model hint
// is deliberately separate: neither raw group text nor a persona is a command.
const echoes = new Set(['逆天', '好耶', '笑死', '哈哈哈', '哈哈哈哈', '离谱', '确实', '绝了', '稳得很', '好家伙', '前排', '芜湖', '有道理', '吃瓜', '收到', '666', '+1']);
const callbacks = new Set(['这次也绝对没有 Bug 吗', '这次也稳得很吗', '这次也一把过吗', '这次也最后一把吗',
  '这次也就五分钟吗', '这次也明天一定吗', '这次也能跑就行吗', '这次也开局就送吗', '这集我好像看过']);
export function isSocialCallback(text: string): boolean { return callbacks.has(text); }

const topics: ReadonlyArray<[string, RegExp]> = [
  ['游戏', /游戏|开黑|组队|上分|排位|开一把|联机|缺一|单机|steam|indie game/iu],
  ['技术', /服务器|部署|上线|运维|发布版本|更新版本|编程|程序|代码|报错|内存|日志|依赖|容器|\b(?:linux|python|rust|docker|bug|arch|ubuntu|npm|git)\b/iu],
  ['影视动漫', /追番|新番|动画|动漫|二次元|电影|剧透|追剧|大结局|漫展/u],
  ['音乐', /音乐|演唱会|新歌|听歌|唱歌|歌单|乐队|吉他|钢琴/u],
  ['吃喝', /聚餐|火锅|奶茶|午饭|晚饭|吃饭|做饭|好吃|咖啡|甜品|夜宵/u],
  ['宠物', /猫|狗狗|小狗|宠物|猫咪|毛孩子|铲屎/u],
  ['出行', /出游|旅行|旅游|自驾|开车|高铁|飞机|酒店|目的地/u],
  ['运动', /球赛|看球|比赛|跑步|骑行|徒步|足球|篮球|健身/u],
  ['工作学习', /开会|项目|文档|面试|考试|作业|上课|毕业|答辩|加班|上班|下班/u],
];

const conflict = /别吵|闭嘴|别插[话嘴]|吵架|别[再来]?烦|滚开|烦死|打起来|人身攻击|傻[逼比]|你有病|去死|都别说|安静点|别打扰|不要插|(?:别|不要|停止).{0,8}(?:开玩笑|接梗|复读|回复|调侃|嘲笑|贴表情|发图)|别提了|别笑|不想笑|勿扰|shut up/iu;
const sensitive = /严肃|认真点|说正事|急救|救命|着火|车祸|生病|医院|手术|去世|丧事|病危|自杀|自残|轻生|不想活|抑郁|报警|诈骗|泄露|密码|验证码|银行卡|住址|手机号|身份证|私聊|隐私|密钥|转账|退款|生产事故|线上故障|数据丢失|紧急|火速|https?:\/\/|\d{7,}/iu;
const support = /难过|伤心|崩溃|失眠|委屈|分手|失恋|好累|疲惫|失业|裁员|压力好大|想哭|不开心|心情不好|害怕|焦虑|紧张|好烦|心累|难受/u;
const comic = /哈哈|笑死|乐死|好笑|绷不住|好家伙|翻车|离谱|逆天|真有你的|好耶|接梗|什么梗|新梗|斗图|吃瓜|绝了|芜湖|发癫|抽象|离大谱|离离原上谱|有内味|笑喷|[🤣😂]|\blol\b/iu;
const imageCue = /笑哭|吃瓜|疑惑|捂脸|庆祝|点赞|惊讶|感谢|可爱/u;
const reactionCue = /哈{2}|笑死|吃瓜|好耶|笑哭|问号|捂脸|无语|绝了|^\?{2,}$|[🤣😂🎉👍👏🤦]|恭喜|太棒了|通关了|^6{3,}$/u;
const setup = /好消息|坏消息|程序能跑|能跑就行|绝对没(?:有)?\s*bug|所有人双手离开键盘|明天开始早睡/iu;
const punchline = /不知道为什[么麼]能跑|你上(?:次|周|星期)也(?:是)?这么说|又双叒|梅开二度|坏消息[，,:：]|这下好了/u;
const unfinished = /(?:我?(?:跟|给|和)?(?:你们|大家|你)?说(?:一?个|件|一件)事[儿情]?|我跟你们说|我跟你说|听我说|我还没说完|先别急|等一下我|稍等我|让我想想|等我一下|还没说完|话说|然后[呢我]*|但是|怎么说呢|事情是这样的|今天我出门|[，、,：:]|[.。]{3,}|…+)[呀啊呢吧哈~ ]*$/u;
const resolved = /(?:已(?:经)?解[决答]|搞定了|解决了|修好了|弄好了|不用[了啦]|不必了|没事了|找到答案|不用(?:再)?[回答查帮]|问题解决|有人回答了|刚才答过|已处理|[谢多]谢[，, ]*(?:大家|各位|我懂了|明白了|知道了)|\b(?:solved|never mind|fixed it)\b)/iu;
const invitation = /有没有人|有谁|有人|谁(?:想|会|懂|来|玩|在|知道|能|有|看)|有没[有]?大[神佬]|大家|各位|群里|群友|大伙|你们|兄弟们|家人们|一起|还有[人谁]|有推荐|求推荐|\b(?:anyone|anybody|everyone|folks)\b/iu;
const question = /[?？]|[吗嘛呢么不呀]$|有没有|有谁|谁(?:想|会|懂|来|玩|在|知道|能|有|看)|求推荐|要不要|来不来|\b(?:anyone|anybody)\b/iu;
const addressed = /[@＠]|^(?:回复|答复|转发|引用|回覆|转自|[>＞])|^(?:你|您)(?!们)|^[!！/.。#＃]/u;
const valediction = /^(?:嗯+|哦+|好的?|行|明白|了解|知道了|在|没|有|没有|是的?|谢谢|多谢|晚安|ok|thanks|bye)[!。~]*$/iu;
const follow = /^(?:这(?:个|种|次|款|里)|那(?:个|种|款|里)|刚才|刚刚|所以|接着|结果|然后|还有|坏消息|它|后来|那[呢么]|我也|终于|没想到|居然|又|为什么|原来|上次|这下)|^.+(?:咋办|怎么办|搞定了|修好了)$/u;

const normalized = (value: string) => value.slice(0, 512).normalize('NFKC').trim().toLowerCase();
const subject = (text: string) => topics.find(([, re]) => re.test(text))?.[0];
const usable = (row: SceneLine) => !!row.id?.trim() && !!row.speaker?.trim() && Number.isSafeInteger(row.at) && row.at >= 0;
const concluded = (text: string) => resolved.test(text) && !/[?？]|(?:还|并|尚|暂)?(?:没(?:有)?|未|不算).{0,4}(?:解[决答]|搞定|修好|处理|弄好)|\b(?:not|never) (?:solved|fixed)\b/iu.test(text);

/** Caller supplies a chronological, visibility-filtered window from one scope.
 * Never infer missing parents, and never import the whole surrounding transcript. */
function relatedLines(current: SceneLine, history: SceneLine[], text: string, topic?: string): SceneLine[] {
  if (current.replyTo) {
    const chain: SceneLine[] = [];
    const used = new Set([current.id]);
    let parent: string | undefined = current.replyTo;
    let through = current.at;
    for (let i = history.length - 1; i >= 0 && parent && chain.length < 5; i--) {
      const row = history[i]!;
      if (row.id !== parent) continue;
      if (row.at > through || used.has(row.id) || history.some(other => other !== row && other.id === row.id)) break;
      used.add(row.id);
      chain.unshift(row);
      through = row.at;
      parent = row.replyTo;
    }
    return chain;
  }
  const related: SceneLine[] = [];
  const last = history.at(-1);
  const linksSetup = punchline.test(text) || /^坏消息呢/u.test(text);
  const continues = follow.test(text) || (!!last && last.speaker === current.speaker && unfinished.test(normalized(last.text)));
  // Topic tags are a local partition, not a guess about the speaker. Ambiguous
  // fragments continue only an adjacent exchange, not a distant keyword match.
  const cluster = topic ?? (continues && last ? subject(normalized(last.text)) : undefined);
  for (let i = history.length - 1; i >= 0 && related.length < 5; i--) {
    const row = history[i]!;
    if (row.target === 'unknown' || row.target === 'other' || row.replyTo || (row.target === 'bot' && current.target !== 'bot')) continue;
    const earlier = normalized(row.text);
    if ((addressed.test(earlier) && !row.bot) || (current.target === 'open' && (sensitive.test(earlier) || conflict.test(earlier)))) continue;
    const gap = current.at - row.at;
    const same = cluster && subject(earlier) === cluster;
    const adjacent = i === history.length - 1 && gap <= 15_000;
    if (same || (text && text === earlier && gap <= 12_000)
      || (linksSetup && setup.test(earlier) && gap <= 30_000)
      || (adjacent && !topic && continues && !cluster)
      || (current.image && row.image && gap <= 12_000)) related.unshift(row);
  }
  return related;
}

/** Read only the last 32 messages / 90 seconds. The opportunity expires from
 * the original inbound time, not from the moment inference or a queue ends. */
export function readScene(lines: readonly SceneLine[]): SocialScene {
  const current: SceneLine = lines.at(-1) ?? { id: '', speaker: '', text: '', target: 'unknown', at: 0 };
  const history = lines.slice(-32, -1).filter(line => usable(line) && line.thread === current.thread && line.id !== current.id
    && line.at <= current.at && current.at - line.at <= 90_000);
  const text = normalized(current.text);
  const topic = subject(text);
  const related = relatedLines(current, history, text, topic);
  const recent = history.filter(row => !row.bot && current.at - row.at <= 10_000);
  const pace = recent.length >= 4 ? 'fast' : recent.length ? 'normal' : 'slow';
  const speakers = new Set<string>();
  if (text && text.length <= 16 && !current.bot && !current.image && !current.replyTo && current.target === 'open') {
    speakers.add(current.speaker);
    for (let i = history.length - 1; i >= 0; i--) {
      const line = history[i]!;
      if (current.at - line.at > 12_000 || line.bot || line.image || line.replyTo || line.target !== 'open'
        || line.text.trim() !== current.text.trim()) break;
      speakers.add(line.speaker);
    }
  }
  const repeats = speakers.size > 1 ? speakers.size : 0;
  const context = [...recent.slice(-3).map(row => normalized(row.text)), text].join('\n');
  const fun = repeats >= 3 || comic.test(text) || current.image && imageCue.test(text) || punchline.test(text) && related.some(row => setup.test(row.text));
  const mood = conflict.test(context) ? 'conflict' : sensitive.test(context) ? 'serious' : support.test(context) ? 'support' : fun ? 'fun' : 'neutral';
  const task = isTaskText(text);
  const openQuestion = current.target === 'open' && !current.replyTo && !addressed.test(text) && invitation.test(text) && question.test(text);
  // A string of laughs or acknowledgements after a resolution is still a
  // closing, not a fresh opportunity. A new topic or question breaks the chain.
  let closing = false;
  if (!openQuestion && !task && !question.test(text) && (fun || current.image || valediction.test(text) || reactionCue.test(text))) {
    for (const row of history.slice(-5).reverse()) {
      if (current.at - row.at > 25_000 || row.bot || row.target !== 'open' || row.replyTo) break;
      const previous = normalized(row.text);
      if (concluded(previous)) { closing = !topic || subject(previous) === topic; break; }
      if (subject(previous) || question.test(previous) || !(row.image || valediction.test(previous) || reactionCue.test(previous))) break;
    }
  }
  const expiresAt = current.at + (repeats >= 3 ? 6_000 : fun || current.image ? 10_000 : openQuestion ? 30_000 : 20_000);
  return { current, related, topic: topic ?? subject(normalized(related.at(-1)?.text ?? '')) ?? (current.image ? '图片' : fun ? '玩笑' : '闲聊'),
    mood, pace, repeats, unfinished: unfinished.test(text), resolved: closing || concluded(text),
    task, openQuestion, expiresAt };
}

/** Fixed directions for the dynamic prompt, not labels to repeat to the speaker.
 * Both the live generator and the ordinary addressed path use this projection. */
export function socialExpression(scene: SocialScene, profile: SocialProfile, signals?: SocialSignals): string {
  if (scene.task || signals?.muted) return '';
  if (scene.mood === 'conflict' || scene.mood === 'serious' || scene.mood === 'support') return '认真回应当下，不玩梗、不翻旧事。';
  if (scene.resolved) return '话题已收尾，简短回应即可，不重开话头。';
  if ((signals?.adjustment ?? 0) < 0) return '收住玩笑，直接回应本句，不揣测对方态度或转述先前反馈。';
  if (signals?.toneCue === 'gentle') return '语气放轻，少开玩笑，不追问或转述先前的情绪，也别假定现在仍是如此。';
  if (signals?.toneCue === 'ease') return '语气平和，跟随眼前的话，不延续先前的情绪判断。';
  if (scene.pace === 'fast') return '大家聊得快，只接被问到的这一句。';
  if (signals?.rest) return '刚有过互动，避免再接同一笑点或连发表情。';
  if (signals?.distant) return '隔了一段时间，只跟随眼前话题，不预设彼此仍然熟络。';
  if (profile.familiarOnly && !signals?.familiar) return '自然礼貌，不预设熟悉或主动调侃。';
  if (profile.tone !== 'serious' && !profile.noTease) {
    if (signals?.toneCue === 'bright') return '可以带一点轻快，跟随当下，不替对方描述心情。';
    if ((signals?.adjustment ?? 0) >= 0.06) return '最近有过明确的友好回应，语气可以稍放松，不默认对方还想听同一个梗。';
  }
  return signals?.familiar ? '有过多次直接对话，称呼自然即可，不假定私人交情或共同经历。' : '';
}

/** Predict a single behavior. The caller must still check permissions, quotas,
 * safety, identity and freshness before execution; this function performs no I/O. */
export function decideSocial(input: SocialInput): SocialDecision {
  const { scene, profile, mode, signals, now } = input;
  const { current, expiresAt, mood, related, repeats } = scene;
  const choice = (action: SocialAction, reason: string, hint?: string, text?: string): SocialDecision => {
    const tone = hint && socialExpression(scene, profile, signals);
    return { action, reason, expiresAt, ...(hint ? { hint: tone && tone !== hint ? `${hint}\n${tone}` : hint } : {}), ...(text ? { text } : {}) };
  };
  const quiet = (reason: string) => choice('silent', reason);
  if (!usable(current) || current.bot || !Number.isSafeInteger(now) || now < current.at) return quiet('缺少有效的真人消息');
  if (current.target === 'bot') {
    if (scene.task) return choice('task', '明确交办，优先解决问题', '认真处理明确请求；核实依据，不把玩笑当事实。');
    return choice('chat', '对方在和我说话', mood === 'conflict' || mood === 'support' || mood === 'serious'
      ? '认真回应当下，不玩梗、不翻旧事。' : '只回应眼前这句，按自己的性格自然表达。');
  }
  const text = normalized(current.text);
  if (current.target !== 'open' || current.replyTo || addressed.test(text)) return quiet('不是开放话题，不抢话');
  if (mode !== 'natural' && mode !== 'lively') return quiet('仅在被叫到时回应');
  if (signals?.muted || profile.noInitiative) return quiet('已要求不主动参与');
  if (!Number.isSafeInteger(expiresAt) || now >= expiresAt) return quiet('已经错过接话时机');
  if (scene.resolved) return quiet('话题已经收尾');
  if (mood === 'conflict' || mood === 'serious') return quiet('当前气氛不适合插话');
  if (scene.task) return quiet('没有明确交办，不主动接手任务');
  if (scene.pace === 'fast') return quiet('大家正在热聊，不抢话');
  if (current.text.length > 512 || (!text && !current.image)) return quiet('没有明确的互动线索');
  if (scene.unfinished) return choice('wait', '对方可能还没说完');
  if (profile.familiarOnly && !signals?.familiar) return quiet('先熟悉这里的交流方式');
  if (matchesInterest(text, profile.avoid) || related.some(row => matchesInterest(normalized(row.text), profile.avoid))) return quiet('避开人格明确不参与的话题');

  const interested = matchesInterest(text, profile.interests);
  const playful = profile.tone === 'dry' || profile.tone === 'playful';
  const adjustment = signals?.adjustment ?? 0;
  if (!Number.isFinite(adjustment) || adjustment <= -0.15) return quiet('近期互动提示需要收敛');
  if (signals?.staleCallback) return quiet('共同笑点已经过时，不主动翻旧梗');
  // Never replace an omitted local joke or reaction with a generated follow-up.
  // A neutral invitation or a present request for support can still stand on its own.
  if (mood !== 'support' && (!scene.openQuestion || mood === 'fun' || current.image || reactionCue.test(text))) {
    if (signals?.rest) return quiet(signals.rest === 'media' ? '刚用过表情，不连续回应' : '刚接过梗，不重复抢话');
    if (adjustment < 0 || signals?.toneCue === 'gentle' || signals?.toneCue === 'ease') return quiet('近期语境不适合再开玩笑');
  }
  const willingness = (profile.initiative === 'outgoing' ? 0.65 : profile.initiative === 'quiet' ? 0.15 : 0.4)
    + (mode === 'lively' ? 0.13 : 0) + (signals?.familiar ? 0.1 : 0) + Math.min(0.12, adjustment)
    + (interested ? profile.interestDriven ? 0.5 : 0.3 : 0);
  const chooseFun = willingness + (playful ? 0.13 : 0) >= 0.51 && profile.tone !== 'serious';
  const react = input.canReact && (chooseFun || profile.tone === 'warm' && willingness >= 0.4);
  if (mood === 'support') {
    if (profile.tone === 'warm' && signals?.familiar && support.test(text) && willingness >= 0.48) {
      return choice('chat', '熟悉的群友正在表达难处', '只温和回应当下的感受，不追问隐私、不开玩笑、不擅自给方案。');
    }
    return quiet('给对方留点空间');
  }
  if (repeats >= 3) {
    if (!chooseFun || !echoes.has(current.text.trim())) return quiet('不跟读陌生内容或不适合的玩笑');
    if (!profile.noTease && (profile.tone === 'dry' || (repeats >= 4 && playful))) {
      return choice('break', '换个说法给复读收尾', '一句话打破复读，只调侃现象，不针对群友。');
    }
    if (!profile.noRepeat) return choice('repeat', '多位群友正在接同一句', undefined, current.text.trim());
    return quiet('人格不跟读');
  }
  if (repeats === 2) return choice('wait', '先看看是否真的在复读');
  if (valediction.test(text)) return quiet('简短应答，不再接最后一句');
  if (current.image) {
    const exchange = related.some(row => row.image && row.speaker !== current.speaker && !row.bot && current.at - row.at <= 12_000);
    if (chooseFun && !profile.noMeme && input.canMeme && (exchange || mood === 'fun')) return choice('meme', '只用贴合当前笑点的已授权图片');
    if (react && mood === 'fun') return choice('react', '贴个表情，不解释图片');
    return quiet('图片语境或可用素材不足');
  }
  const inviting = /大家|各位|一起|大伙|群友|有没有人|有人.{0,8}(?:玩|来|看|开黑|组队)|\b(?:anyone|everybody)\b/iu.test(text);
  if (scene.openQuestion && willingness >= (interested || inviting ? 0.4 : 0.55)) {
    return choice('chat', interested ? '大家在聊人格感兴趣的话题' : '群友在邀请大家一起聊',
      '接住开放的话题，简短说看法或问一句，不假装亲历，不替人承诺。');
  }
  if (chooseFun && !profile.noTease && signals?.callback && isSocialCallback(signals.callback)
    && !question.test(text) && !matchesInterest(signals.callback, profile.avoid)) {
    return choice('banter', '有本群共同笑点，轻轻带过', undefined, signals.callback);
  }
  if (chooseFun && /什么梗|啥梗|新梗|这梗|又是什么梗/u.test(text)) {
    return choice('ask', '不确定梗的来历，先问一句', '自然问一句梗的含义，不编造出处，不主动联网。');
  }
  if (react && reactionCue.test(text)) return choice('react', '用一个表情接住情绪');
  if (chooseFun && !profile.noMeme && input.canMeme && /吃瓜|笑哭|捂脸|斗图|笑死|绷不住/u.test(text)) {
    return choice('meme', '有应景的已审核表情包，不另发文字');
  }
  if (chooseFun && mood === 'fun') {
    // A lone exclamation, even repeated by one person, is not a setup for a joke.
    if (echoes.has(text.replace(/[!。~]+$/u, '')) || /^(?:哈+|[🤣😂]+|lol)[!。~]*$/u.test(text)) return quiet('只有一声感叹，不另起话头');
    if (playful && !profile.noTease) return choice('banter', '顺着眼前的笑点接一句', '短句接梗，不复述、解释或攻击群友；没看懂就别硬接。');
  }
  if (interested && willingness >= 0.65) {
    return choice('ask', '遇到自己喜欢的话题', '顺着当前兴趣点轻轻问一句，不假装有现实经历。');
  }
  return quiet('没有合适的接话机会');
}
