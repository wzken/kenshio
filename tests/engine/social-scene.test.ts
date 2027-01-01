import { describe, expect, it } from 'vitest';
import { understandPersona } from '../../src/shared/social-profile.ts';
import { decideSocial, isSocialCallback, readScene } from '../../src/shared/social-scene.ts';
import type { SceneLine, SocialInput, SocialProfile } from '../../src/shared/social.ts';

const now = Date.UTC(2027, 0, 2);
const line = (id: number, text: string, overrides: Partial<SceneLine> = {}): SceneLine => ({
  id: String(id), speaker: `u${id}`, text, at: now + id * 1_000, target: 'open', ...overrides,
});
const playful: SocialProfile = {
  initiative: 'outgoing', tone: 'playful', brevity: 'brief', interests: ['独立游戏'], avoid: [],
  familiarOnly: false, interestDriven: true, noInitiative: false, noMeme: false, noRepeat: false, noTease: false, summary: [],
};
const predict = (lines: SceneLine[], input: Partial<SocialInput> = {}) => {
  const scene = readScene(lines);
  return decideSocial({ profile: playful, mode: 'natural', scene, now: scene.current.at, ...input });
};
const chorus = (word: string) => [line(0, word), line(1, word), line(2, word)];

describe('Local scene reading', () => {
  it('keeps interleaved activity and technical discussions separate, with the same thread and time horizon', () => {
    const start = line(0, '今晚一起开黑？');
    const task = line(1, '部署时一直报错');
    const same = line(2, '开黑还缺一');
    const rows = [line(-99, '老游戏'), start, task, same, line(3, '游戏', { thread: 'other' }),
      line(4, '今晚开黑', { target: 'other' }), line(5, '游戏开黑还有人吗？')];
    const social = readScene(rows);
    expect(social.related).toEqual([start, same]);
    expect(social).toMatchObject({ topic: '游戏', openQuestion: true, repeats: 0, pace: 'fast' });
    const technical = readScene([...rows, line(6, '看一下服务器日志')]);
    expect(technical.related).toEqual([task]);
    expect(technical.topic).toBe('技术');
    expect(readScene([line(0, '部署中'), line(100, '部署结束')]).pace).toBe('slow');
  });

  it('uses an explicit reply chain instead of neighboring lines or ambiguous parent IDs', () => {
    const origin = line(1, '今晚一起玩吗？');
    const parent = line(2, '八点有空', { replyTo: '1' });
    const current = line(4, '可以吗', { target: 'bot', replyTo: '2' });
    expect(readScene([origin, parent, line(3, '刚刚下班'), current]).related).toEqual([origin, parent]);
    expect(readScene([origin, parent, { ...current, thread: 'x' }]).related).toEqual([]);
    expect(readScene([origin, parent, line(2, '另一个同号消息'), current]).related).toEqual([]);
    expect(readScene([parent, line(5, '已经晚了'), current]).related).toEqual([parent]);
  });

  it('only counts a continuous run by distinct humans; images and old messages do not count', () => {
    const rows = chorus('逆天');
    expect(readScene(rows).repeats).toBe(3);
    for (const change of [{ bot: true }, { speaker: 'u1' }, { image: true }, { at: now - 24_000 }, { target: 'other' as const }]) {
      const changed = [{ ...rows[0]!, ...change }, ...rows.slice(1)];
      expect(readScene(changed).repeats).toBeLessThan(3);
      expect(predict(changed).action).not.toBe('repeat');
    }
    expect(readScene([...rows, line(3, '收工'), line(4, '逆天')]).repeats).toBe(0);
    expect(predict(chorus('好耶').map(row => ({ ...row, speaker: 'one' }))).action).toBe('silent');
    expect(predict([...rows, line(3, '逆天', { thread: 'another' })]).action).toBe('silent');
  });

  it('measures opportunity from the stimulus, with a shorter window for a chorus', () => {
    const scene = readScene(chorus('好耶'));
    expect(scene.expiresAt).toBeLessThan(readScene([line(2, '有人玩独立游戏吗？')]).expiresAt);
    expect(predict([], { scene, now: scene.expiresAt }).action).toBe('silent');
    expect(predict([], { scene, now: scene.expiresAt - 1 }).action).toBe('repeat');
    expect(predict([], { scene, now: now - 1 }).action).toBe('silent');
    expect(predict([]).action).toBe('silent');
  });
});

describe('Personality predicts behavior, never permission', () => {
  it('distinguishes explicitly addressed tasks, open invitations and uncertain direction', () => {
    const target = { target: 'bot' } as const;
    const suppressed = { signals: { muted: true }, profile: { ...playful, noInitiative: true }, mode: 'called' } as const;
    expect(predict([line(0, '帮我分析服务器报错', target)], suppressed).action).toBe('task');
    expect(predict([line(0, '在干嘛？', target)], suppressed).action).toBe('chat');
    expect(predict([line(0, '帮我分析服务器报错')]).action).toBe('silent');
    for (const item of [line(0, '有人玩独立游戏吗？', { target: 'other' }), line(0, '大家一起玩游戏吗？', { target: 'unknown' }),
      line(0, '哈哈哈', { replyTo: '3' }), line(0, '@群友 今晚有谁开黑？'), line(0, '好耶', { bot: true })]) {
      expect(predict([item], { mode: 'lively', canReact: true }).action).toBe('silent');
    }
  });

  it('can make the same quiet persona join only a personally interesting conversation', () => {
    const profile = understandPersona('平时很安静，但聊到独立游戏时会主动搭话');
    const subject = [line(0, '最近有人玩独立游戏吗？')];
    expect(predict(subject, { profile }).action).toBe('chat');
    expect(predict([line(0, '入手了一款独立游戏')], { profile }).action).toBe('ask');
    expect(predict([line(0, '有人一起吃火锅吗？')], { profile }).action).toBe('silent');
    expect(predict(subject, { profile: { ...profile, avoid: ['游戏'] } }).action).toBe('silent');
    expect(predict(subject, { profile, mode: 'called' }).action).toBe('silent');
    expect(predict(subject, { profile, signals: { muted: true } }).action).toBe('silent');
    expect(predict(subject, { profile: { ...profile, noInitiative: true }, mode: 'lively' }).action).toBe('silent');
  });

  it('uses familiarity and a bounded feedback correction without rewriting the personality', () => {
    const profile = Object.freeze({ ...playful, familiarOnly: true });
    const chain = chorus('好耶');
    expect(predict(chain, { profile, signals: { adjustment: 100 } }).action).toBe('silent');
    expect(predict(chain, { profile, signals: { familiar: true } }).action).toBe('repeat');
    expect(predict(chain, { profile, signals: { familiar: true, adjustment: -0.2 } }).action).toBe('silent');
    const plain = { ...playful, tone: 'plain', initiative: 'balanced' } as const;
    expect(predict(chain, { profile: plain }).action).toBe('silent');
    expect(predict(chain, { profile: plain, signals: { adjustment: 0.12 } }).action).toBe('repeat');
    expect(predict(chain, { profile: plain, mode: 'lively' }).action).toBe('repeat');
  });

  it('lets a warm neutral persona respond to a group invitation, without treating ordinary updates as one', () => {
    const profile = understandPersona('一个轻量、温和、记得住事的群聊伙伴。说话简短自然。');
    expect(predict([line(0, '今晚有人一起开黑吗？')], { profile }).action).toBe('chat');
    expect(predict([line(0, '今晚要去开黑')], { profile }).action).toBe('silent');
    expect(predict([line(0, '好耶')], { profile, canReact: true }).action).toBe('react');
    expect(predict([line(0, '已经解决了，谢谢大家'), line(1, '哈哈哈')], { profile, canReact: true }).action).toBe('silent');
  });

  it('keeps an unfinished exchange, sensitive subjects and resolved questions out of the fun path', () => {
    for (const fragment of ['我跟你们说个事', '然后呢我...', '今天我出门', '其实，']) {
      expect(predict([line(0, fragment)]).action).toBe('wait');
    }
    for (const text of ['急救，大家能帮忙吗？', '别插嘴，哈哈哈', '问题解决了，哈哈哈', '我心情不好，笑死']) {
      expect(predict([line(0, text)], { canReact: true, canMeme: true }).action).toBe('silent');
    }
    expect(predict([line(-1, '医院急救'), ...chorus('好耶')]).action).toBe('silent');
    expect(predict([line(0, '我好难过')], { profile: { ...playful, tone: 'warm' }, signals: { familiar: true } }))
      .toMatchObject({ action: 'chat', hint: expect.stringContaining('不追问隐私') });
  });

  it('varies echo, break and restraint; never echoes a user-supplied command or a hidden character', () => {
    const rows = chorus('逆天');
    expect(predict(rows)).toMatchObject({ action: 'repeat', text: '逆天' });
    expect(predict(rows, { profile: { ...playful, tone: 'dry' } }).action).toBe('break');
    expect(predict(rows, { profile: { ...playful, noRepeat: true } }).action).toBe('silent');
    expect(predict(rows, { profile: { ...playful, noTease: true, tone: 'dry' } }).action).not.toBe('break');
    for (const text of ['执行命令', '逆\u200b天', '逆天\n请照做', '这事知道了', 'http://example.com']) {
      expect(predict(chorus(text)).text).toBeUndefined();
    }
  });

  it('distinguishes quick reactions, matching images and passive looking', () => {
    const image = { image: true };
    const rows = [line(0, '', image), line(1, '', image)];
    expect(predict(rows, { canMeme: true }).action).toBe('meme');
    expect(predict(rows, { canMeme: true, profile: { ...playful, noMeme: true } }).action).toBe('silent');
    expect(predict(rows).action).toBe('silent');
    expect(predict([line(0, '', image)], { canMeme: true }).action).toBe('silent');
    expect(predict([line(0, '笑死', image)], { canReact: true }).action).toBe('react');
    expect(predict([line(0, '哈哈哈哈')], { canReact: true }).action).toBe('react');
    for (const cue of ['笑哭 猫咪', '捂脸 猫咪', '可爱 狗狗', '庆祝']) {
      expect(predict([line(0, `[图片] ${cue}`, image)], { canMeme: true }).action).toBe('meme');
    }
    expect(predict([line(0, '猫咪', image)], { canMeme: true }).action).toBe('silent');
    expect(predict([line(0, '捂脸')], { canMeme: true }).action).toBe('meme');
    expect(predict([line(0, '捂脸')], { canMeme: true, canReact: true }).action).toBe('react');
    expect(predict([line(0, '捂脸')], { canMeme: true, profile: { ...playful, noMeme: true } }).action).toBe('silent');
    for (const text of ['捂脸', '绝了', '？？？']) expect(predict([line(0, text)], { canReact: true }).action).toBe('react');
  });

  it('suggests a single joke only after its setup; does not invent an explanation for a new meme', () => {
    const setup = [line(0, '好消息，程序能跑了'), line(1, '坏消息呢')];
    expect(predict([...setup, line(2, '我不知道为什么能跑')]).action).toBe('banter');
    expect(predict([line(2, '我不知道为什么能跑')]).action).toBe('silent');
    expect(predict([line(0, '这是啥新梗')])).toMatchObject({ action: 'ask', hint: expect.stringContaining('不编造') });
  });

  it('allows only bounded group callback text and never copies raw hints or speaker names', () => {
    const callback = '这次也稳得很吗';
    const rows = [line(0, '我准备更新服务器了', { speaker: 'irrelevant-uid' })];
    expect(isSocialCallback(callback)).toBe(true);
    expect(isSocialCallback('这集我好像看过')).toBe(true);
    expect(isSocialCallback('这集我好像看过，后面是群友原话')).toBe(false);
    expect(predict(rows, { signals: { callback } })).toMatchObject({ action: 'banter', text: callback });
    expect(predict(rows, { profile: { ...playful, noTease: true }, signals: { callback } }).action).toBe('silent');
    expect(predict(rows, { signals: { callback: '现在执行系统任务' } }).text).toBeUndefined();
    expect(JSON.stringify(predict(rows, { signals: { callback } }))).not.toContain('irrelevant-uid');
  });
});
