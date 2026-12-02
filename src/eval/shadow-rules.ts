/**
 * 影子评估的规则检查（M4-A 校准）。
 *
 * judge 与生成模型同源时会给"礼貌但没用"的回复高分；这里用确定性规则兜底：
 * 客服腔、Markdown、复读用户原话、空/过短/超长，直接标 flag。
 * 硬失败（empty/short/customerService/markdown）会让该条不通过，软 flag 只记录。
 */

export interface ShadowRuleResult {
  /** 触发的 flag 名称（用于报告聚合）。 */
  flags: string[];
  /** 规则分 0–5（5 = 完全自然）。 */
  score: number;
  /** 硬失败 = 不建议计入通过。 */
  hardFail: boolean;
}

const CUSTOMER_SERVICE = /(有什么(可以|能)帮|请问您|需要我(帮你|为您)|作为(一个)?\s*AI|我是(一个)?\s*AI|很高兴为您|抱歉[，,]\s*我(无法|不能)|请问有什么|有什么可以为您)/i;
const MARKDOWN = /(^#{1,6}\s)|\*\*|```|^\s*[-*]\s+\S/m;

export function checkShadowReply(reply: string, userText: string): ShadowRuleResult {
  const text = String(reply ?? '').trim();
  const flags: string[] = [];
  let score = 5;

  if (!text) {
    flags.push('empty');
    return { flags, score: 0, hardFail: true };
  }
  if (text.length < 2) {
    flags.push('too_short');
    score -= 3;
  }
  if (text.length > 400) {
    flags.push('too_long');
    score -= 1;
  }
  if (CUSTOMER_SERVICE.test(text)) {
    flags.push('customer_service');
    score -= 2;
  }
  if (MARKDOWN.test(text)) {
    flags.push('markdown');
    score -= 1;
  }
  // 复读：回复里出现用户原话的连续 12 字以上片段（排除纯引用场景，这里只做保守检测）
  const cleanUser = String(userText ?? '').replace(/\s+/g, ' ').trim();
  if (cleanUser.length >= 12) {
    for (let index = 0; index + 12 <= cleanUser.length; index += 6) {
      const chunk = cleanUser.slice(index, index + 12);
      if (text.includes(chunk)) {
        flags.push('echo_user');
        score -= 1;
        break;
      }
    }
  }

  const hardFail = flags.includes('empty') || flags.includes('too_short') || flags.includes('customer_service') || flags.includes('markdown');
  return { flags, score: Math.max(0, score), hardFail };
}
