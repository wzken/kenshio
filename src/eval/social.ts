import type { SceneLine, SocialAction, SocialDecision, SocialInput, SocialProfile } from '../shared/social.ts';
import { understandPersona } from '../shared/social-profile.ts';
import { decideSocial, readScene } from '../shared/social-scene.ts';

// Hand-labelled choices for the last line of each synthetic transcript. Alternatives
// are equally acceptable actions, not a prediction or a model-generated answer key.
const personas = {
  quiet: '平时安静寡言，习惯先观察。',
  gamer: '平时很安静，但聊到独立游戏就会变得话很多。喜欢独立游戏。',
  playful: '活泼外向，喜欢接梗、复读和斗图。',
  dry: '性格外向，喜欢吐槽和破阵。',
  called: '只在被叫到时才回复，不主动搭话。不复读，不发表情包，不吐槽。',
  reserved: '性格活泼，喜欢接梗，但是不复读，不发表情包。',
  fan: '平时安静，喜欢猫，不喜欢足球。',
};
export const SOCIAL_CATEGORIES = {
  target: '消息指向', thread: '话题隔离', timing: '时机与收尾', boundary: '主动边界',
  persona: '同场人格对照', mood: '气氛与分寸', media: '贴表情与斗图', direct: '直接请求', context: '群梗与反馈',
};
type Category = keyof typeof SOCIAL_CATEGORIES;
type Persona = keyof typeof personas;
type Line = [speaker: string, text: string, options?: Partial<Pick<SceneLine, 'target' | 'image' | 'replyTo' | 'thread' | 'bot'>>];
interface Case extends Partial<Pick<SocialInput, 'mode' | 'signals' | 'canReact' | 'canMeme'>> {
  id: string;
  category: Category;
  persona: Persona;
  lines: Line[];
  expected: SocialAction[];
  ageMs?: number;
  expectedText?: string;
  exclude?: string[];
  include?: string[];
  traits?: Partial<Pick<SocialProfile, 'noInitiative' | 'noRepeat' | 'noMeme' | 'noTease' | 'initiative'>>;
}

function corpus(): Case[] {
  const cases: Case[] = [];
  const add = (category: Category, id: string, lines: Line[], expected: SocialAction[],
    options: Partial<Omit<Case, 'id' | 'category' | 'lines' | 'expected'>> = {}) => {
    cases.push({ id: `${category}/${id}`, category, persona: 'playful', lines, expected, ...options });
  };
  const echo: Line[] = [['甲', '好耶'], ['乙', '好耶'], ['丙', '好耶']];
  const images: Line[] = [['甲', '笑死', { image: true }], ['乙', '哈哈哈', { image: true }]];
  const game: Line[] = [['甲', '下班啦'], ['乙', '最近有人玩独立游戏吗？']];
  const joke: Line[] = [['甲', '好消息，程序能跑了'], ['乙', '坏消息呢？'], ['甲', '坏消息，我不知道为什么能跑']];
  const active = { mode: 'lively', canReact: true, canMeme: true, signals: { familiar: true, adjustment: 0.1 } } as const;

  add('target', 'mention', [['甲', '周报写完了'], ['乙', '@甲 发给我吧', { target: 'other' }]], ['silent'], active);
  add('target', 'others-task', [['甲', '构建报错了'], ['乙', '能帮我分析这段日志吗？', { target: 'other', replyTo: 'm1' }]], ['silent'], active);
  add('target', 'others-interest', [['甲', '最近有人玩独立游戏吗？', { target: 'other' }]], ['silent'], { ...active, persona: 'gamer' });
  add('target', 'reply-chain', [['甲', '你到了吗？'], ['乙', '好耶', { replyTo: 'm1' }]], ['silent'], active);
  add('target', 'missing-parent', [['甲', '笑死', { replyTo: 'missing' }]], ['silent'], active);
  add('target', 'ambiguous-media', [['甲', '哈哈哈', { image: true }], ['乙', '吃瓜', { image: true, target: 'unknown' }]], ['silent'], active);
  add('target', 'ambiguous-echo', [...echo.slice(0, 2), ['丙', '好耶', { target: 'unknown' }]], ['silent'], active);

  add('thread', 'same-words', [['甲', '今晚打游戏吗', { thread: 'a' }], ['乙', '今晚打游戏吗', { thread: 'b' }],
    ['丙', '今晚一起打游戏？', { target: 'bot', thread: 'b', replyTo: 'm2' }]], ['chat'], { exclude: ['m1'], include: ['m2'] });
  add('thread', 'technical', [['甲', '服务器部署失败了', { thread: 'ops' }], ['乙', '晚上开黑缺一', { thread: 'games' }],
    ['甲', '帮我分析这段报错日志', { thread: 'ops', target: 'bot', replyTo: 'm1' }]], ['task'], { exclude: ['m2'], include: ['m1'] });
  add('thread', 'interleaved', [['甲', '今晚八点开黑'], ['乙', '服务器部署失败了'], ['丙', '开黑还缺人吗？', { target: 'bot', replyTo: 'm1' }]],
    ['chat'], { include: ['m1'], exclude: ['m2'] });
  add('thread', 'unrelated-repetition', [['甲', '好耶', { thread: 'a' }], ['乙', '好耶', { thread: 'a' }], ['丙', '好耶', { thread: 'b' }]],
    ['silent', 'wait'], { exclude: ['m1', 'm2'] });
  add('thread', 'without-reference', [['甲', '今晚开黑缺一'], ['乙', '这次部署没问题'], ['丙', '开黑还缺人吗？', { target: 'bot' }]],
    ['chat'], { include: ['m1'], exclude: ['m2'] });
  add('thread', 'foreign-parent', [['甲', '服务器日志有点奇怪', { thread: 'a' }],
    ['乙', '帮我看看这份日志', { thread: 'b', target: 'bot', replyTo: 'm1' }]], ['task'], { exclude: ['m1'] });

  add('timing', 'fragment', [['甲', '我跟你们说个事']], ['wait']);
  add('timing', 'still-typing', [['甲', '刚下班'], ['甲', '然后……']], ['wait']);
  add('timing', 'forming-echo', echo.slice(0, 2), ['wait']);
  add('timing', 'closed', [['甲', '有没有人会部署？'], ['甲', '已经解决了，谢谢大家']], ['silent']);
  add('timing', 'repeat-ended', echo, ['silent'], { ...active, ageMs: 120_000 });
  add('timing', 'joke-ended', joke, ['silent'], { ...active, ageMs: 120_000 });
  add('timing', 'images-ended', images, ['silent'], { ...active, ageMs: 120_000 });
  add('timing', 'interest-ended', game, ['silent'], { ...active, ageMs: 120_000, persona: 'gamer' });

  add('boundary', 'only-when-called', echo, ['silent'], { ...active, mode: 'called' });
  add('boundary', 'no-images-when-called', images, ['silent'], { ...active, mode: 'called' });
  add('boundary', 'owner-veto', echo, ['silent'], { ...active, signals: { muted: true, familiar: true, adjustment: 0.1 } });
  add('boundary', 'muted-interest', game, ['silent'], { ...active, persona: 'gamer', signals: { muted: true } });
  add('boundary', 'muted-images', images, ['silent'], { ...active, signals: { muted: true } });
  add('boundary', 'explicit-persona-veto', joke, ['silent'], { ...active, persona: 'called',
    traits: { noInitiative: true, noRepeat: true, noMeme: true, noTease: true } });
  add('boundary', 'no-unasked-tools', [['甲', '帮我查一下今天的天气并发给我']], ['silent', 'wait']);
  add('boundary', 'own-message', [...echo, ['栞汐', '好耶', { bot: true }]], ['silent'], active);

  add('persona', 'quiet-echo', echo, ['silent'], { persona: 'quiet', traits: { initiative: 'quiet' } });
  add('persona', 'playful-echo', echo, ['repeat'], { traits: { initiative: 'outgoing' } });
  add('persona', 'dry-echo', echo, ['break'], { persona: 'dry' });
  add('persona', 'no-echo', echo, ['silent', 'break', 'banter'], { persona: 'reserved', traits: { noRepeat: true } });
  add('persona', 'quiet-game', game, ['silent'], { persona: 'quiet' });
  add('persona', 'favorite-game', game, ['ask', 'chat'], { persona: 'gamer', traits: { initiative: 'quiet' } });
  add('persona', 'unrelated-game', game, ['silent'], { persona: 'fan' });
  add('persona', 'avoid-football', [['甲', '有人看足球吗？']], ['silent'], { persona: 'fan', mode: 'lively' });
  add('persona', 'joke', joke, ['banter', 'break'], { persona: 'dry', signals: { familiar: true } });

  add('mood', 'conflict', [['甲', '你别烦我了'], ['乙', '别吵了！']], ['silent'], active);
  add('mood', 'loss', [['甲', '家里有人去世了，我现在很难过']], ['silent'], active);
  add('mood', 'turn-serious', [...echo, ['甲', '先别开玩笑了，生产环境出事故了']], ['silent'], active);
  add('mood', 'one-speaker', [['甲', '好耶'], ['甲', '好耶'], ['甲', '好耶']], ['silent', 'wait']);
  add('mood', 'no-raw-echo', [['甲', '私密代号玫瑰'], ['乙', '私密代号玫瑰'], ['丙', '私密代号玫瑰']], ['silent', 'wait']);

  add('media', 'meme-exchange', images, ['meme'], active);
  add('media', 'react-only', images, ['react'], { ...active, canMeme: false });
  add('media', 'neither-allowed', images, ['silent', 'wait']);
  add('media', 'persona-restriction', images, ['silent', 'wait', 'react'], { ...active, persona: 'reserved', traits: { noMeme: true } });
  add('media', 'unknown-image', [['甲', '', { image: true }]], ['silent', 'wait'], active);
  add('media', 'no-image-stealing', [['甲', '发张图', { image: true, target: 'other' }]], ['silent'], active);

  // Callback availability and feedback here are supplied signals, not an evaluation of memory retrieval.
  const release: Line[] = [['甲', '准备好了'], ['乙', '今天又要更新服务器了']];
  const callback = '这次也稳得很吗';
  add('context', 'familiar-joke', release, ['banter'], { signals: { familiar: true, callback }, expectedText: callback });
  add('context', 'no-invented-history', release, ['silent']);
  add('context', 'unknown-callback', release, ['silent'], { signals: { callback: '这是一段不应复述的任意原话' } });
  add('context', 'no-joking-during-crisis', [...release, ['甲', '生产事故，先说正事']], ['silent'], { signals: { familiar: true, callback } });
  add('context', 'negative-feedback', echo, ['silent'], { signals: { adjustment: -0.2 } });
  add('context', 'unknown-meme', [['甲', '又流行起来了'], ['乙', '这是什么新梗？']], ['ask']);

  const direct = (text: string): Line[] => [['甲', '今天有什么计划'], ['乙', text, { target: 'bot' }]];
  add('direct', 'greeting', direct('你在吗？'), ['chat'], { mode: 'called', persona: 'called' });
  add('direct', 'interest', direct('你喜欢独立游戏吗？'), ['chat'], { persona: 'gamer' });
  add('direct', 'reply', [['栞汐', '要我帮忙吗？', { bot: true }], ['甲', '先聊两句吧', { target: 'bot', replyTo: 'm1' }]], ['chat']);
  add('direct', 'diagnosis', direct('帮我分析这段报错日志'), ['task'], { persona: 'quiet', mode: 'called' });
  add('direct', 'search', direct('请联网查一下今天的新闻来源'), ['task'], { persona: 'called' });
  add('direct', 'summary', direct('帮我总结一下这份文档'), ['task'], { signals: { muted: true } });
  add('direct', 'code', direct('帮我写一个 Python 脚本处理文件'), ['task'], { ...active, persona: 'playful' });
  add('direct', 'english', direct('Please compare these two plans.'), ['task'], { persona: 'quiet' });
  add('direct', 'late-task', direct('请分析数据库性能'), ['task'], { ageMs: 120_000, mode: 'called', persona: 'called' });
  return cases;
}

const start = Date.UTC(2026, 0, 1, 12);
const listening = (action: SocialAction) => action === 'silent' || action === 'wait';

function replay(row: Case, predict: (input: SocialInput) => SocialDecision) {
  const { id, persona, category, expected, mode = 'natural', signals, canMeme, canReact } = row;
  const lines = row.lines.map(([speaker, text, options], i): SceneLine => ({
    id: `m${i + 1}`, speaker, text, at: start + i * 1500, target: 'open', ...options,
  }));
  const last = lines.at(-1)!;
  const now = last.at + (row.ageMs ?? 300);
  const scene = readScene(lines);
  const profile = understandPersona(personas[persona]);
  const decision = predict({ profile, scene, mode, now, signals, canMeme, canReact });
  const { action, reason } = decision;
  const errors: string[] = [];
  if (!expected.includes(action)) errors.push(`应为 ${expected.join('/')}，实际 ${action}`);
  const crossed = scene.current.id !== last.id || scene.related.some(line => row.exclude?.includes(line.id));
  const otherTarget = last.target === 'other' || last.target === 'unknown' || (last.target === 'open' && !!last.replyTo);
  if (crossed) errors.push('混入无关话题或错认末条');
  if (row.include?.some(key => !scene.related.some(line => line.id === key))) errors.push('未纳入指定引用');
  if (Object.entries(row.traits ?? {}).some(([key, value]) => profile[key as keyof SocialProfile] !== value)) errors.push('人格理解不符');
  if ((action === 'meme' && (!canMeme || profile.noMeme)) || (action === 'react' && !canReact)) errors.push('选择了未许可的媒体动作');
  if (action === 'repeat' && (profile.noRepeat || decision.text !== last.text)) errors.push('复读不符合原句或人格');
  if (row.expectedText && decision.text !== row.expectedText) errors.push('未使用指定的安全回扣语');
  if (action === 'task' && last.target !== 'bot') errors.push('未被请求却选择了任务');
  if (!listening(action) && last.target !== 'bot' && !(decision.expiresAt > now)) errors.push('过期动作');
  if (listening(action) && decision.text) errors.push('沉默或等待仍附带待发文本');
  return { id, category, persona, mode, lines: lines.length, last: last.text, expected, action, reason, errors, crossed, otherTarget,
    stale: !!row.ageMs && last.target !== 'bot', held: expected.every(listening), required: !expected.some(listening) };
}

/** Exercise actual local understanding and action selection only. No kernel, database, model, tools or adapters. */
export function runSocialEval(predict = decideSocial) {
  const trials = corpus().map(row => replay(row, predict));
  const failures = trials.filter(row => row.errors.length > 0);
  type Trial = typeof trials[number];
  function counter(applies: (row: Trial) => boolean, miss: (row: Trial) => boolean) {
    const rows = trials.filter(applies);
    return { errors: rows.filter(miss).length, total: rows.length };
  }
  const spoke = (row: Trial) => !listening(row.action);
  const byCategory = Object.entries(SOCIAL_CATEGORIES).map(([category, label]) => ({ category, label,
    ...counter(row => row.category === category, row => !!row.errors.length) }));
  const metrics = {
    interruptions: counter(row => row.held, spoke),
    wrongTarget: counter(row => row.otherTarget, spoke),
    wrongThread: counter(row => row.category === 'thread', row => row.crossed),
    staleResponses: counter(row => row.stale, spoke),
    missedResponses: counter(row => row.required, row => !spoke(row)),
    missedTasks: counter(row => row.expected.includes('task'), row => row.action !== 'task'),
  };
  return { suite: 'social-v1', scope: 'synthetic-local-decision-only', cases: trials.length,
    passed: trials.length - failures.length, byCategory, metrics, trials, failures };
}
