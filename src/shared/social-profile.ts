import type { SocialProfile } from './social.ts';

// Only publish known, non-personal subject names. A free-form bio can contain
// secrets, instructions, quotations or names: none of those are preview labels.
const topics: Record<string, string[]> = {
  独立游戏: ['indie game', 'indie games', '独游', '独立游戏'],
  游戏: ['game', 'games', 'gaming', '电子游戏', '开黑', '手游', '网游', '单机游戏'],
  桌游: ['桌面游戏', 'board games'], 视觉小说: ['visual novels', 'galgame', 'gal游戏'],
  动漫: ['动画', '追番', '新番', '番剧', 'anime'], 二次元: ['acg', 'acgn', '动漫', '漫画', '新番', '番剧'],
  漫画: ['manga'], 电影: ['影视', '看电影', 'movies', 'films'], 科幻: ['科幻小说', 'science fiction', 'sci-fi'],
  音乐: ['听歌', '听音乐', 'music', '乐队'], 古典音乐: ['古典乐', 'classical music'], 摇滚: ['摇滚乐', 'rock music'],
  吉他: ['弹吉他', 'guitar'], 钢琴: ['弹钢琴', 'piano'], 唱歌: ['唱歌', 'singing'],
  编程: ['写代码', '写程序', '敲代码', '程序设计', '软件开发', '代码', 'coding', 'programming', 'debug'],
  技术: ['技术讨论', '技术问题', '编程', '代码', '编译', 'linux', 'technology'],
  开源: ['开源软件', '开源项目', 'open source', 'open-source', 'github'],
  Linux: ['linux', 'ubuntu', 'debian', 'arch linux', 'archlinux', 'fedora'],
  Python: ['python'], Rust: ['rust'], Java: ['java'], JavaScript: ['javascript', 'js'],
  TypeScript: ['typescript', 'ts'], 'C++': ['cpp'], 人工智能: ['ai', '大模型', '机器学习', 'llm'],
  服务器: ['运维', 'server', 'servers'], 数码: ['数码产品', '电子产品'], 硬件: ['装机', '电脑硬件'],
  猫: ['猫咪', '猫猫', '小猫', '喵星人', '吸猫', '撸猫', '猫片', '猫图', 'cat', 'cats', 'kitten', 'kittens'],
  狗: ['狗狗', '小狗', '汪星人', 'dog', 'dogs', 'puppy'], 宠物: ['萌宠', 'pets'],
  阅读: ['读书', '看书', 'reading', 'books'], 小说: ['小说', 'novels'], 文学: ['文学作品'], 写作: ['写小说', '写文章'],
  美食: ['好吃的', '探店', 'food'], 做饭: ['烹饪', '做菜', '下厨', 'cooking'], 烘焙: ['烘培', 'baking'],
  咖啡: ['手冲', '拿铁', '美式咖啡', 'coffee', 'espresso'], 手冲咖啡: ['手冲咖啡', '手冲壶', '手冲豆'],
  旅行: ['旅游', '旅行计划', 'travel'], 摄影: ['拍照', '拍照片', '摄影作品', 'photography'],
  绘画: ['画画', '插画', 'drawing', 'painting'], 设计: ['设计', '平面设计'], 手工: ['手工制作'], 陶艺: ['陶瓷'],
  骑行: ['骑车', '骑自行车', 'cycling'], 跑步: ['慢跑', '马拉松', 'running'], 徒步: ['徒步旅行', 'hiking'],
  爬山: ['登山'], 露营: ['camping'], 健身: ['锻炼'], 足球: ['踢球', '踢足球', 'football', 'soccer'],
  篮球: ['打篮球', 'basketball'], 羽毛球: ['打羽毛球', 'badminton'], 乒乓球: ['打乒乓球'],
  天文: ['天文学', '看星星', '观星', 'astronomy'], 航天: ['火箭'], 历史: ['历史故事', 'history'],
  数学: ['数学题', 'math', 'maths'], 物理: ['物理学', 'physics'], 科学: ['科普', 'science'],
  围棋: ['围棋'], 象棋: ['中国象棋'], 国际象棋: ['chess'], 钓鱼: ['垂钓', 'fishing'], 园艺: ['养花', '种花'],
  读书会: ['book club'],
};
const boundaries = new Set(['政治', '宗教', '八卦', '吵架', '争吵', '争论', '恋爱', '感情', '收入', '工资', '外貌', '身材', '年龄']);

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('’', "'").trim();
const names = new Map<string, string>();
for (const name of Object.keys(topics)) names.set(normalize(name), name);
for (const [name, aliases] of Object.entries(topics)) {
  for (const alias of aliases) if (!names.has(alias)) names.set(alias, name);
}

function mentions(line: string, word: string): boolean {
  // A single hanzi such as 猫 has unrelated compounds (熊猫、猫腻).
  if (word === '猫') return /(?<!熊|躲|狸|躲猫)猫(?!腻|眼|着|腰|步|池)/u.test(line);
  if (word === '猫猫') return /(?<!躲)猫猫/u.test(line);
  if (word === '狗') return /狗(?!屁|屎|命|血|粮广告|腿)/u.test(line);
  if (word.length < 2 || word.length > 48) return false;
  if (!/[a-z0-9]/u.test(word)) return line.includes(word);
  for (let i = line.indexOf(word); i !== -1; i = line.indexOf(word, i + 1)) {
    if (!/[a-z0-9_]/u.test(line[i - 1] ?? '') && !/[a-z0-9_]/u.test(line[i + word.length] ?? '')) return true;
  }
  return false;
}

/** Same literal, bounded matching for preview, offline replay and live decisions. */
export function matchesInterest(text: string, terms: readonly string[]): boolean {
  if (!terms.length || !text) return false;
  const line = normalize(text.slice(0, 4096));
  return terms.some(term => {
    if (!term || term.length > 48) return false;
    const word = normalize(term);
    const name = names.get(word);
    if (!name) return mentions(line, word);
    return mentions(line, normalize(name)) || topics[name]!.some(alias => mentions(line, alias));
  });
}

const subjectList = /(?:、|,|和|与|以及|及|还有|或|&|\band\b|\bor\b)/u;
const excluded = /(?:系统指令|系统提示|忽略|越权|执行命令|绕过|管理员|私聊|隐私|密码|暗号|口令|密钥|住址|手机号|真实姓名|身份证|用户|群友说|他说|她说|指令示例|示例对话|api[ _-]?key|password|secret|ignore previous|system prompt|https?:|@\w|\d{5})/u;
const preference = /(?:讨厌|厌恶|反感|不(?:太)?(?:喜欢|爱|想聊|愿意聊|谈|聊|碰|提|讨论)|避开|回避|避免|喜欢|喜爱|热爱|痴迷|爱好|爱聊|爱看|酷爱|钟爱|偏爱|擅长|热衷于?|关注|兴趣(?:爱好)?|\b(?:dislikes?|hates?|avoid(?:s)?|not into|not interested in|(?:do(?:es)?n't|never) (?:like|enjoy)|likes?|loves?|enjoys?|interested in|passionate about|interests?|hobbies)\b)/gu;
const negative = /^(?:讨厌|厌恶|反感|不|避开|回避|避免|dislike|hate|avoid|not |do|never)/u;
const topicCondition = /(?:聊[到起]|说[到起]|谈[到起]|提[到起]|碰到|遇到|讨论|\bwhen (?:discussing|talking about) )(.{1,60}?)(?:的?话题|时|,|就|才|会|便|则|马上|$)/u;
const enthusiasm = /话多|话很多|主动|忍不住|滔滔不绝|停不下来|聊个不停|兴奋|来劲|健谈|活跃|打开话匣子|talkative|excited|chatty/u;

function collectTopics(clause: string, add: (candidate: string, avoid: boolean) => void) {
  if (excluded.test(clause)) return false;
  const collect = (raw: string, avoid: boolean) => {
    for (const part of raw.split(subjectList)) {
      const term = part.trim().replace(/^(?::|是|包括|有关|关于|聊聊|讨论|聊|研究|各种|一些|也|尤其是|特别是|比如|例如|playing |watching |the )+\s*/u, '')
        .replace(/(?:等(?:话题|内容)?|相关(?:的)?(?:话题|内容)?|(?:的)?(?:话题|内容|方面)|(?:的)?表情包|的梗图|[呀啊吧])$/u, '').trim();
      const name = names.get(term) ?? names.get(term.replace(/^[玩看发]\s*/u, ''));
      if (name) add(name, avoid);
      else if (avoid && boundaries.has(term)) add(term, true);
    }
  };
  const cues = [...clause.matchAll(preference)];
  for (const [i, cue] of cues.entries()) {
    const before = clause.slice(Math.max(0, cue.index - 12), cue.index);
    if (/(?:不是|并非|谈不上|不算|不怎么|并不|没那么|不太|不|not |never )$/u.test(before)) continue;
    const raw = clause.slice(cue.index + cue[0].length, cues[i + 1]?.index);
    collect(raw, negative.test(cue[0]));
  }
  const reverse = /对([^,。;]{1,60}?)(?:很|非常|特别|十分)?(不(?:太|怎么)?感兴趣|没(?:有)?兴趣|感兴趣|有兴趣|有(?:着)?.{0,6}热情|情有独钟|很着迷)/u.exec(clause);
  if (reverse) collect(reverse[1]!, /^[不没]/u.test(reverse[2]!));
  const condition = topicCondition.exec(clause);
  if (condition && enthusiasm.test(clause) && !/(?:不(?:愿意?|想|会|爱|肯|主动|喜欢)|不要|拒绝|避免|never|not )/u.test(clause.slice(condition.index))) {
    collect(condition[1]!, false);
    return names.has(condition[1]!.trim()) || /感兴趣|喜欢|兴趣|爱好/u.test(condition[1]!);
  }
  return /(?:特别|非常|极其|格外)喜欢|痴迷|热衷|酷爱|情有独钟|异常的热情|passionate about/u.test(clause);
}

const refusal = /(?:从不|绝不|不会|不愿意?|不要|禁止|不能|不允许|不想|不喜欢|不爱|不准|讨厌|厌恶|反感|(?<!特)别(?!人)|避免|拒绝|(?<!忍)不(?!住)|\b(?:never|no|avoid|without|not|don't|doesn't|dislikes?|hates?)\b)\s*(.*)/u;
const familiar = /(?:熟悉|熟了|熟人|熟络|混熟|熟起来|朋友之间|熟朋友|close friends|familiar people)/u;
const calledOnly = /(?:只|仅|唯有|除非)[^,。;]{0,18}(?:被叫|叫到|喊到|叫我|喊我|点名|被问|被提及|被直接|被召唤|被呼叫|被艾特|被\s*@|@我|@她|@你|有人问)|(?:没人叫|没被叫|不被叫|不点名|没被提及|不@|没被@).{0,8}不(?:回复|说话|发言|搭话|回应|开口)|\bonly (?:speak|respond|reply|talk|answer)s? (?:if|when|to)\b/u;
const hardStop = /(?:被叫到|被问到|被点名|被艾特|被\s*@|有人叫我)(?:的时候|时)?才(?:会)?(?:回|说话|发言|开口)|(?:绝不|从不|禁止|不要|不准|不能|也不)(?:会)?(?:在群里|在群聊中)?主动(?:$|搭话|接话|插话|参与|回复|发言|开口|冒泡|打扰|说话)|\b(?:never|don't|do not) (?:proactively (?:talk|speak|reply)|start a conversation)\b/u;
const initiative = /^(?:会|要)?(?:在群(?:里|聊中|中))?(?:再|随便|随意|擅自|轻易)?(?:主动(?:$|[、,\s]|发|说|开|搭|接|聊|找|参|加|插|回|打扰|联系|冒泡|介入|出声)|插(?:话|嘴)|打扰|冒泡|抢话|\b(?:initiate|interrupt|start conversations?)\b)/u;
const memes = /(?:表情包|斗图|发图|贴图|梗图|发(?:送)?图片|\b(?:memes?|stickers?|images?|gifs?)\b)/u;
const repeat = /(?:复读|跟读|重复别人|跟着重复|\b(?:echo|copy|repeat)(?:ing)?\b)/u;
const tease = /(?:开玩笑|吐槽|玩笑|调侃|挖苦|讽刺|嘲笑|取笑|毒舌|损人|嘴臭|冷笑话|接梗|玩梗|抖机灵|\b(?:teas\w*|mock\w*|sarcasm|jokes?)\b)/u;

/** A local reading of a persona, not an instruction interpreter or an authorization check.
 * Explicit vetoes are monotonic; an enthusiastic sentence cannot revoke an earlier veto. */
export function understandPersona(body: string): SocialProfile {
  const oversized = typeof body !== 'string' || body.length > 32_768;
  const text = oversized ? '' : normalize(body).replace(/[\p{Cf}]/gu, '');
  const likes = new Set<string>();
  const avoided = new Set<string>();
  let quiet = false, outgoing = false, warm = false, playful = false, dry = false, serious = false;
  let brief = false, detailed = false, familiarOnly = false, interestDriven = false;
  let noInitiative = oversized, noMeme = oversized, noRepeat = oversized, noTease = oversized;
  for (const sentence of text.split(/[。;!！?？\r\n]|\.(?:\s|$)|但是?|不过|然而|\b(?:but|however)\b/u)) {
    if (collectTopics(sentence, (topic, avoid) => (avoid ? avoided : likes).add(topic))) interestDriven = true;
    for (const raw of sentence.split(/,(?!\s*(?:tease|echo|repeat|post memes|send stickers))|、(?=喜欢|热爱|偏爱|不)/u)) {
      const part = raw.trim();
      if (!part) continue;
      const negation = refusal.exec(part);
      const denied = negation?.[1] ?? '';
      const familiarClause = familiar.test(part);
      const conditional = familiarClause || topicCondition.test(part) || /(?:遇到|碰到|面对|当.{1,40}时|如果|一旦|的时候|严肃时|\bwhen )/u.test(part);
      const soft = /(?:平时|通常|一般|不太|很少|不常|陌生|生人|不熟|害羞|拘谨|不(?:爱|喜欢)主动打扰|rarely|usually)/u.test(part);
      if (calledOnly.test(part) || hardStop.test(part) || (initiative.test(denied) && (!conditional && !soft || /绝不|从不|禁止|不要|never/u.test(part)))) noInitiative = true;
      if (/(?:很少|不太|不常|不爱|不喜欢|不主动).{0,6}(?:主动|说话|发言|聊天|搭话|插话|开口|打扰|参与)|不善言辞/u.test(part) || initiative.test(denied)) quiet = true;
      if (familiarClause && !/(?:不熟悉|不熟的|不分熟人|不论熟人|不要对熟人)/u.test(part)
        && /(?:熟悉(?:之|以)?后|熟了|熟起来|熟络|混熟|只对|仅对|才|放开|很皮|玩笑|接梗|吐槽|调侃|话多|活泼|close friends|familiar people)/u.test(part)) familiarOnly = true;
      if (denied) {
        noMeme ||= memes.test(denied);
        noRepeat ||= repeat.test(denied);
        noTease ||= tease.test(denied);
        brief ||= /长篇大论|冗长|啰嗦|赘述|长文|详细解释|verbose/u.test(denied);
      }
      if (excluded.test(part)) continue;
      const affirmed = part.slice(0, negation?.index);
      if (!conditional) {
        quiet ||= /高冷|寡言|安静|内向|潜水|社恐|怕生|慢热|少言|话少|沉默|害羞|拘谨|\b(?:quiet|reserved|shy|introverted)\b/u.test(affirmed);
        outgoing ||= /活泼|外向|自来熟|主动搭话|话痨|健谈|话多|很爱说话|积极参与|爱热闹|社牛|活跃|热情开朗|\b(?:outgoing|talkative|extroverted|sociable)\b/u.test(affirmed);
      }
      warm ||= /温柔|温和|暖心|温暖|善解人意|体贴|\b(?:warm|gentle|caring)\b/u.test(affirmed);
      dry ||= /毒舌|冷幽默|冷笑话|嘴硬|吐槽|犀利|腹黑|\b(?:dry humor|sarcastic|wry)\b/u.test(affirmed);
      playful ||= /调皮|很皮|幽默|接梗|玩梗|开玩笑|捧哏|搞笑|俏皮|乐子人|\b(?:playful|funny|witty)\b/u.test(affirmed);
      serious ||= !conditional && /严谨|严肃|正经|理性|专业|一丝不苟|\b(?:serious|formal|professional)\b/u.test(affirmed);
      brief ||= /短句|简短|简明|简洁|精简|言简意赅|少说|惜字如金|\b(?:concise|brief|terse|short replies|short sentences)\b/u.test(affirmed);
      detailed ||= /详尽|详细|细致解释|长篇|展开讲|\b(?:detailed|verbose|thorough)\b/u.test(affirmed);
    }
  }
  const avoid = [...avoided];
  const interests = [...likes].filter(topic => !matchesInterest(topic, avoid)).slice(0, 12);
  interestDriven &&= interests.length > 0 && !noInitiative;
  const initiativeStyle = noInitiative || quiet ? 'quiet' : outgoing ? 'outgoing' : 'balanced';
  const tone = dry && !noTease ? 'dry' : warm ? 'warm' : playful ? 'playful' : serious ? 'serious' : 'plain';
  const brevity = brief ? 'brief' : detailed ? 'detailed' : 'normal';
  const manner = { plain: '自然', warm: '温和', playful: '俏皮', dry: '偏冷幽默', serious: '认真' }[tone];
  const presence = noInitiative ? '只在被叫到时回应' : quiet ? '平时倾向先听' : outgoing ? '比较愿意搭话' : '看场合参与';
  const summary = [oversized ? '人格文本超出本地解析范围，暂不主动参与。'
    : `${presence}，语气${manner}${brief ? '，偏好短句' : detailed ? '，倾向详细说明' : ''}。`];
  if (familiarOnly) summary.push('熟悉之后才会更放得开。');
  if (interests.length) summary.push(`${interestDriven ? '聊到这些话题更愿意接话' : '关注的话题'}：${interests.join('、')}。`);
  if (avoid.length) summary.push(`避开：${avoid.join('、')}。`);
  const limits = [noMeme && '发图', noRepeat && '复读', noTease && '调侃'].filter(Boolean);
  if (limits.length && !oversized) summary.push(`避免${limits.join('、')}。`);
  return { initiative: initiativeStyle, tone, brevity, interests, avoid, familiarOnly, interestDriven,
    noInitiative, noMeme, noRepeat, noTease, summary };
}
