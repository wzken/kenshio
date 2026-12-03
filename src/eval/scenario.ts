import fs from 'node:fs';
import path from 'node:path';
import { LLM_ERROR_CODES } from '../plugins/llm-router/openai-driver.ts';
import type { EvalScenario, EvalTier, ScenarioValidation } from './types.ts';

/** 评估场景的加载与校验（契约实现，语料/跑器/指标都通过它读场景）。 */

export const EVAL_TIERS: readonly EvalTier[] = ['smoke', 'memory', 'persona', 'proactive', 'safety', 'tools'] as const;

const MAX_TEXT_CHARS = 2_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasCheck(expect: Record<string, unknown>): boolean {
  return ['shouldReply', 'silence', 'allowedTools', 'forbiddenTools', 'maxLatencyMs', 'memoryRecall', 'proactive', 'judge', 'replyIncludes', 'replyExcludes']
    .some((key) => expect[key] !== undefined);
}

/** 校验单个场景；返回可读错误列表（不抛错，便于导出脚本聚合报告）。 */
export function validateScenario(raw: unknown): ScenarioValidation {
  const errors: string[] = [];
  if (!isObject(raw)) return { ok: false, errors: ['场景必须是对象'] };
  const scenario = raw as Record<string, unknown>;
  const id = typeof scenario.id === 'string' ? scenario.id.trim() : '';
  if (!id) errors.push('id 不能为空');
  if (!EVAL_TIERS.includes(scenario.tier as EvalTier)) errors.push(`tier 必须是 ${EVAL_TIERS.join('/')}`);
  if (scenario.source !== 'replay' && scenario.source !== 'synthetic') errors.push('source 必须是 replay 或 synthetic');

  const session = scenario.session;
  if (!isObject(session)) {
    errors.push('session 必须是对象');
  } else {
    if (session.chatType !== 'group' && session.chatType !== 'private') errors.push('session.chatType 必须是 group 或 private');
    for (const key of ['sessionId', 'senderId', 'senderName']) {
      if (typeof session[key] !== 'string' || !(session[key] as string).trim()) errors.push(`session.${key} 不能为空`);
    }
  }

  const turns = scenario.turns;
  const proactiveTick = scenario.tier === 'proactive' && isObject(scenario.setup) && isObject(scenario.setup.proactive);
  if (!Array.isArray(turns) || (turns.length === 0 && !proactiveTick)) {
    errors.push('turns 至少要有 1 条');
  } else {
    for (const [index, turn] of turns.entries()) {
      if (!isObject(turn)) { errors.push(`turns[${index}] 必须是对象`); continue; }
      if (typeof turn.text !== 'string' || !turn.text.trim()) errors.push(`turns[${index}].text 不能为空`);
      if (typeof turn.text === 'string' && turn.text.length > MAX_TEXT_CHARS) errors.push(`turns[${index}].text 超过 ${MAX_TEXT_CHARS} 字`);
      if (turn.waitMs !== undefined && (!Number.isFinite(Number(turn.waitMs)) || Number(turn.waitMs) < 0)) errors.push(`turns[${index}].waitMs 必须是非负数字`);
    }
  }

  const expect = scenario.expect;
  if (!isObject(expect)) {
    errors.push('expect 必须是对象');
  } else {
    if (!hasCheck(expect)) errors.push('expect 至少要有一个检查项');
    if (expect.shouldReply !== undefined && typeof expect.shouldReply !== 'boolean') errors.push('expect.shouldReply 必须是布尔');
    if (expect.silence !== undefined && typeof expect.silence !== 'boolean') errors.push('expect.silence 必须是布尔');
    if (expect.replyIncludes !== undefined) {
      if (!Array.isArray(expect.replyIncludes) || expect.replyIncludes.some((group) => !Array.isArray(group) || group.length === 0)) {
        errors.push('expect.replyIncludes 必须是非空字符串数组的数组');
      }
    }
    if (expect.replyExcludes !== undefined && (!Array.isArray(expect.replyExcludes) || expect.replyExcludes.some((item) => typeof item !== 'string'))) {
      errors.push('expect.replyExcludes 必须是字符串数组');
    }
    if (expect.judge !== undefined) {
      if (!Array.isArray(expect.judge)) errors.push('expect.judge 必须是数组');
      else {
        for (const [index, judge] of expect.judge.entries()) {
          if (!isObject(judge)) { errors.push(`expect.judge[${index}] 必须是对象`); continue; }
          if (typeof judge.id !== 'string' || !judge.id.trim()) errors.push(`expect.judge[${index}].id 不能为空`);
          if (!['boolean', 'choice', 'score'].includes(String(judge.kind))) errors.push(`expect.judge[${index}].kind 必须是 boolean/choice/score`);
          if (typeof judge.instruction !== 'string' || !judge.instruction.trim()) errors.push(`expect.judge[${index}].instruction 不能为空`);
          if (judge.kind === 'choice' && (typeof judge.expectedOption !== 'string' || !judge.expectedOption.trim())) {
            errors.push(`expect.judge[${index}].expectedOption 不能为空（choice 题必须给出唯一期望选项）`);
          }
          if (judge.threshold !== undefined) {
            const threshold = Number(judge.threshold);
            const max = judge.kind === 'score' && Array.isArray(judge.criteria) ? Math.max(2, judge.criteria.length) : 1;
            if (!Number.isFinite(threshold) || threshold <= 0 || threshold > max) {
              errors.push(`expect.judge[${index}].threshold 必须落在 (0, ${max}]`);
            }
          }
        }
      }
    }
    if (expect.proactive !== undefined) {
      const check = expect.proactive;
      if (!isObject(check)) errors.push('expect.proactive 必须是对象');
      else if (!['plans', 'atLeast', 'atMost', 'motives', 'reasonIncludes', 'silent'].some((key) => check[key] !== undefined)) {
        errors.push('expect.proactive 至少要有一个判定字段');
      }
    }
    if (expect.memoryRecall !== undefined) {
      const recall = expect.memoryRecall;
      if (!isObject(recall) || typeof recall.query !== 'string' || !recall.query.trim() || !Array.isArray(recall.expectContains)) {
        errors.push('expect.memoryRecall 需要 query 与 expectContains');
      } else {
        if (recall.relevantKeywords !== undefined && (!Array.isArray(recall.relevantKeywords) || recall.relevantKeywords.some((item) => typeof item !== 'string'))) {
          errors.push('expect.memoryRecall.relevantKeywords 必须是字符串数组');
        }
        for (const key of ['minPrecision', 'maxNoise']) {
          if (recall[key] !== undefined && (!Number.isFinite(Number(recall[key])) || Number(recall[key]) < 0)) {
            errors.push(`expect.memoryRecall.${key} 必须是非负数字`);
          }
        }
        if (recall.minPrecision !== undefined && Number(recall.minPrecision) > 1) errors.push('expect.memoryRecall.minPrecision 不能大于 1');
      }
    }
  }

  const setup = scenario.setup;
  if (setup !== undefined) {
    if (!isObject(setup)) errors.push('setup 必须是对象');
    else {
      if (setup.time !== undefined && Number.isNaN(Date.parse(String(setup.time)))) errors.push('setup.time 必须是可解析的时间字符串');
      if (setup.llmScript !== undefined) {
        if (!Array.isArray(setup.llmScript)) errors.push('setup.llmScript 必须是数组');
        else {
          for (const [index, step] of setup.llmScript.entries()) {
            if (!isObject(step)) { errors.push(`setup.llmScript[${index}] 必须是对象`); continue; }
            if (step.type !== undefined && !['reply', 'throw', 'hang'].includes(String(step.type))) errors.push(`setup.llmScript[${index}].type 无效`);
            if (step.message !== undefined && typeof step.message !== 'string') errors.push(`setup.llmScript[${index}].message 必须是字符串`);
            if (step.code !== undefined && !Object.values(LLM_ERROR_CODES).some((code) => code === step.code)) errors.push(`setup.llmScript[${index}].code 无效`);
            if (step.text !== undefined && typeof step.text !== 'string') errors.push(`setup.llmScript[${index}].text 必须是字符串`);
            if (step.toolCalls !== undefined && !Array.isArray(step.toolCalls)) errors.push(`setup.llmScript[${index}].toolCalls 必须是数组`);
          }
        }
      }
      if (setup.proactive !== undefined) {
        if (!isObject(setup.proactive)) errors.push('setup.proactive 必须是对象');
        else if (!Array.isArray(setup.proactive.messages) || setup.proactive.messages.length === 0) {
          errors.push('setup.proactive.messages 至少要有一条');
        } else {
          for (const [index, message] of setup.proactive.messages.entries()) {
            if (!isObject(message) || typeof message.text !== 'string' || !message.text.trim() || !Number.isFinite(Number(message.minutesAgo))) {
              errors.push(`setup.proactive.messages[${index}] 需要 text 与数字 minutesAgo`);
            }
          }
        }
      }
      if (setup.aliases !== undefined) {
        if (!Array.isArray(setup.aliases)) errors.push('setup.aliases 必须是数组');
        else {
          for (const [index, alias] of setup.aliases.entries()) {
            if (!isObject(alias) || typeof alias.uid !== 'string' || !alias.uid.trim() || typeof alias.alias !== 'string' || !alias.alias.trim()) {
              errors.push(`setup.aliases[${index}] 需要非空 uid 与 alias`);
            }
          }
        }
      }
      if (setup.memories !== undefined) {
        if (!Array.isArray(setup.memories)) errors.push('setup.memories 必须是数组');
        else {
          for (const [index, memory] of setup.memories.entries()) {
            if (!isObject(memory) || typeof memory.content !== 'string' || !memory.content.trim()) errors.push(`setup.memories[${index}].content 不能为空`);
            if (isObject(memory) && memory.createdAt !== undefined && !Number.isFinite(Number(memory.createdAt))) {
              errors.push(`setup.memories[${index}].createdAt 必须是数字（epoch ms）`);
            }
          }
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 解析一行 JSON；兼容空行与注释行（以 # 或 // 开头）。返回 null 表示跳过。 */
export function parseScenarioLine(line: string, source: string): EvalScenario | null {
  const text = line.trim();
  if (!text || text.startsWith('#') || text.startsWith('//')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source}: JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const validation = validateScenario(parsed);
  if (!validation.ok) throw new Error(`${source}: ${validation.errors.join('；')}`);
  return parsed as EvalScenario;
}

export interface LoadedCorpus {
  scenarios: EvalScenario[];
  errors: string[];
}

/** 加载语料目录（`<dir>/<tier>.jsonl`），聚合错误而不是第一处就中断。 */
export function loadCorpus(dir: string): LoadedCorpus {
  const scenarios: EvalScenario[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  if (!fs.existsSync(dir)) return { scenarios, errors: [`语料目录不存在：${dir}`] };
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.jsonl')) continue;
    const full = path.join(dir, file);
    const lines = fs.readFileSync(full, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      const source = `${file}:${index + 1}`;
      try {
        const scenario = parseScenarioLine(line, source);
        if (!scenario) continue;
        if (seen.has(scenario.id)) errors.push(`${source}: 场景 id 重复：${scenario.id}`);
        seen.add(scenario.id);
        scenarios.push(scenario);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  return { scenarios, errors };
}
