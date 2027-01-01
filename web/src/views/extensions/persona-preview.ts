import type { Participation, SceneLine, SocialAction, SocialScene } from '../../../../src/shared/social.ts';

export const modeNames = {
  called: '叫我再说', natural: '按人格自然参与', lively: '积极参与',
} satisfies Record<Participation, string>;

export const actionNames = {
  silent: '保持沉默', wait: '先听下去', react: '贴个表情', repeat: '跟着复读', break: '打破复读',
  banter: '顺口接梗', ask: '追问一句', meme: '发张表情包', chat: '自然接话', task: '认真处理',
} satisfies Record<SocialAction, string>;

export const moodNames = {
  neutral: '日常聊天', fun: '轻松起哄', support: '需要关心', serious: '认真讨论', conflict: '有争执',
} satisfies Record<SocialScene['mood'], string>;

export const scenes = [
  { label: '一起复读', script: '小林：逆天\n阿雨：逆天\n白茶：逆天' },
  { label: '兴趣话题', script: '小林：最近有人玩独立游戏吗？' },
  { label: '别人在聊', script: '阿雨：文档还差一张图。\n小林：@阿雨 明天能发我吗？' },
  { label: '认真求助', script: '白茶：刚更新了服务器。\n白茶：@机器人 帮我分析服务器报错。' },
  { label: '斗图', script: '阿雨：[图片] 猫猫震惊\n小林：[图片] 哈哈哈' },
] as const;

/** Local simulation only. No real member IDs, stored histories or permissions. */
export function previewLines(script: string, name: string): SceneLine[] {
  const lines = script.slice(0, 1200).split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-12);
  const aliases = new Set(['机器人', 'bot', name.trim().toLowerCase()]);
  return lines.map((line, index) => {
    const match = /^([^：:\s]{1,16})[：:]\s*(.+)$/u.exec(line);
    const text = match?.[2] ?? line;
    const mentions = [...text.matchAll(/(?:^|\s)[@＠]([^\s，,。！!？?：:]+)/gu)].map(m => m[1].toLowerCase());
    const target = !mentions.length ? 'open' : mentions.every(id => aliases.has(id)) ? 'bot' : 'other';
    return { id: `line-${index}`, at: 100_000 + index * 2_000, speaker: match?.[1] ?? '群友',
      text, target, image: text.includes('[图片]') };
  });
}
