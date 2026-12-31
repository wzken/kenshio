import { definePlugin } from '#kenshio/sdk';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  scopeKeyOf,
  writeJsonAtomic,
  type Context,
  type ModelSlotValue,
  type PluginConfigSchema,
  type UnifiedMessageEvent,
  type WebuiRequest,
  type WebuiResponse,
  type WebuiService,
} from '#kenshio/sdk';
import { isUsableSample, sanitizeSample, stratifiedSample, type PersonaSample } from './sampler.ts';
import { analyzeStyle, generateCandidate, reviewCandidate, type StyleProfile } from './learn.ts';

export const { name, inject, apply, packageId } = definePlugin('ext-persona-learn', ['pipeline'], setup);

export const schema: PluginConfigSchema = {
  title: '表达习惯采样',
  fields: {
    enabled: { type: 'boolean', label: '启用群聊语料采集', default: true },
    minSamples: { type: 'number', label: '最少样本数（不足不生成）', default: 8, slider: { min: 4, max: 50, step: 1 } },
    maxSamples: { type: 'number', label: '每次送模样本上限', default: 40, slider: { min: 8, max: 80, step: 1 } },
    minConfidence: { type: 'number', label: '最低置信度（0~1）', default: 0.6, slider: { min: 0.1, max: 0.95, step: 0.05 } },
    goal: { type: 'string', label: '学习方向（natural/warm/concise/humorous/professional/proactive/group_style）', default: 'natural' },
    model: { type: 'model', label: '自学习模型（留空=系统 distill 模型）', default: { uid: '' } },
  },
};

const GOALS: Record<string, string> = {
  natural: '减少模板感和机器腔，更像自然的群聊发言，保持角色身份稳定。',
  warm: '更关注对方情绪，先回应感受再给内容，语气温暖包容。',
  concise: '缩短回复，先给结论再补细节，减少重复与客套。',
  humorous: '学习轻松幽默的节奏，但不复制具体梗、不开攻击性玩笑。',
  professional: '结构清楚、措辞准确，不确定的内容明确说明。',
  proactive: '更善于追问细节、承接话题，在合适时提供下一步建议。',
  group_style: '贴近群聊整体氛围，不强化单一方向，保持角色稳定。',
};

const SCOPE_RE = /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/;
const MAX_SAMPLES = 2000;
const MAX_SAMPLES_PER_GROUP = 300;
const MAX_FEATURES = 200;
const MAX_SEEN_KEYS = 500;
const LEARNING_TIMEOUT_MS = 45_000;

interface LearnedFeature {
  id: string;
  scopeKey: string;
  goal: string;
  confidence: number;
  profile: StyleProfile;
  candidateBlock: string;
  candidateSummary: string;
  review: string;
  examples: string[];
  sampleCount: number;
  generatedAt: number;
}

function scopeTarget(scopeKey: string): { platform: string; groupId: string } | undefined {
  const match = /^([A-Za-z0-9_-]+):group:([A-Za-z0-9_.:@-]+)$/.exec(scopeKey);
  if (!match) return undefined;
  return { platform: match[1] === 'web' ? 'web' : match[1]!, groupId: match[2]! };
}

function publicFeature(feature: LearnedFeature): Record<string, unknown> {
  return {
    id: feature.id,
    scopeKey: feature.scopeKey,
    goal: feature.goal,
    confidence: feature.confidence,
    generatedAt: feature.generatedAt,
    sampleCount: feature.sampleCount,
    examples: feature.examples,
    summary: feature.candidateSummary,
    review: feature.review,
    traits: {
      tone: feature.profile.tone,
      verbosity: feature.profile.verbosity,
      sentenceRhythm: feature.profile.sentenceRhythm,
      punctuation: feature.profile.punctuation,
      emojiStyle: feature.profile.emojiStyle,
      interactionPatterns: feature.profile.interactionPatterns,
      humorStyle: feature.profile.humorStyle,
      avoidPatterns: feature.profile.avoidPatterns,
      evidenceSummary: feature.profile.evidenceSummary,
    },
  };
}

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  void ctx.inject(['sessionAccess', 'longTermMemory'], child => {
    if (child.longTermMemory.mode === 'full' && child.longTermMemory.writer) installLearning(child, config);
  });
}

function installLearning(ctx: Context, config: Record<string, unknown>): void {
  const provider = ctx.longTermMemory;
  let active = true;
  ctx.effect(() => () => { active = false; });
  const writable = () => active && ctx.get('longTermMemory') === provider && provider.mode === 'full' && Boolean(provider.writer);
  const minSamples = Math.max(4, Number(config.minSamples) || 8);
  const maxSamples = Math.min(200, Math.max(8, Number(config.maxSamples) || 40));
  const minConfidence = Math.min(0.95, Math.max(0.1, Number(config.minConfidence) || 0.6));
  const goal = GOALS[String(config.goal ?? 'natural')] ?? GOALS.natural!;
  const storeDir = path.join(typeof config.__dataDir === 'string' ? config.__dataDir : path.resolve('data'), 'plugin-data', 'ext-persona-learn');
  const samplesFile = path.join(storeDir, 'samples.json');
  const featuresFile = path.join(storeDir, 'features.json');
  let samples: PersonaSample[] = [];
  let features: LearnedFeature[] = [];
  const seen = new Set<string>();
  const learning = new Set<string>();
  const activeLearnControllers = new Map<string, AbortController>();
  let nextId = 1;
  let saveTimer: NodeJS.Timeout | undefined;

  try {
    const raw = JSON.parse(fs.readFileSync(samplesFile, 'utf8')) as { nextId?: number; samples?: PersonaSample[]; seenKeys?: unknown };
    if (Array.isArray(raw.samples)) {
      samples = raw.samples
        .filter((s) => s && Number.isSafeInteger(s.id) && typeof s.text === 'string' && typeof s.scopeKey === 'string' && scopeTarget(s.scopeKey))
        .slice(-MAX_SAMPLES);
      const kept: PersonaSample[] = [];
      const perGroup = new Map<string, number>();
      for (let i = samples.length - 1; i >= 0; i--) {
        const sample = samples[i]!;
        const count = perGroup.get(sample.scopeKey) ?? 0;
        if (count >= MAX_SAMPLES_PER_GROUP) continue;
        perGroup.set(sample.scopeKey, count + 1);
        kept.unshift(sample);
      }
      samples = kept;
      nextId = Math.max(1, Number(raw.nextId) || 1, ...samples.map((s) => Number(s.id) + 1));
      if (Array.isArray(raw.seenKeys)) {
        for (const key of raw.seenKeys.slice(-MAX_SEEN_KEYS)) {
          if (typeof key === 'string' && key) seen.add(key);
        }
      }
    }
  } catch {
    // empty
  }
  try {
    const raw = JSON.parse(fs.readFileSync(featuresFile, 'utf8')) as unknown;
    if (Array.isArray(raw)) features = raw.filter((item): item is LearnedFeature => Boolean(item && typeof item.id === 'string' && typeof item.scopeKey === 'string' && scopeTarget(item.scopeKey))).slice(-MAX_FEATURES);
  } catch {
    // empty
  }

  const saveSamples = (): void => {
    try {
      fs.mkdirSync(storeDir, { recursive: true });
      const seenKeys = [...seen].slice(-MAX_SEEN_KEYS);
      writeJsonAtomic(samplesFile, { version: 1, nextId, samples, seenKeys });
    } catch { /* 样本落盘失败不阻断聊天 */ }
  };
  const saveFeatures = (): void => {
    try {
      fs.mkdirSync(storeDir, { recursive: true });
      writeJsonAtomic(featuresFile, features.slice(-MAX_FEATURES));
    } catch { /* 特征落盘失败不阻断 */ }
  };
  const scheduleSave = (): void => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = undefined; saveSamples(); }, 2000);
    saveTimer.unref?.();
  };
  ctx.effect(() => () => {
    if (saveTimer) clearTimeout(saveTimer);
    for (const controller of activeLearnControllers.values()) {
      try { controller.abort(new Error('插件已卸载，人格学习中止')); } catch { /* ignore */ }
    }
    activeLearnControllers.clear();
    saveSamples();
  });

  // 仅采集通过门控的旁听消息和成功提交的回合。
  const sampleEvent = (event: UnifiedMessageEvent, scopeKey: string): void => {
    if (!writable()) return;
    if (event.chatType !== 'group' || event.synthetic || event.skipMemory === true || !event.groupId || !event.senderId) return;
    if (!scopeTarget(scopeKey)) return;
    if (event.text.trim().startsWith('/')) return;
    const text = sanitizeSample(event.text);
    if (!isUsableSample(text)) return;
    const dedupe = event.messageId
      ? `mid:${scopeKey}:${event.messageId}`
      : crypto.createHash('sha256').update(`${scopeKey}|${event.senderId}|${text}`).digest('hex').slice(0, 24);
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    if (seen.size > MAX_SEEN_KEYS) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    samples.push({
      id: nextId++, groupId: event.groupId, userId: event.senderId, text,
      createdAt: Date.now(), scopeKey,
    });
    const groupCount = samples.filter((sample) => sample.scopeKey === scopeKey).length;
    if (groupCount > MAX_SAMPLES_PER_GROUP) {
      let remaining = groupCount - MAX_SAMPLES_PER_GROUP;
      samples = samples.filter((sample) => {
        if (remaining > 0 && sample.scopeKey === scopeKey) { remaining--; return false; }
        return true;
      });
    }
    if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
    scheduleSave();
  };
  ctx.on('turn/observed', ({ event, scopeKey }) => sampleEvent(event, scopeKey));
  ctx.on('turn/completed', ({ event, scopeKey, outcome }) => {
    if (outcome === 'committed') sampleEvent(event, scopeKey);
  });

  function scopeSamples(scopeKey: string): PersonaSample[] {
    return samples.filter((sample) => sample.scopeKey === scopeKey);
  }

  function summaryPayload(scopeKey?: string): Record<string, unknown> {
    const scopes = new Map<string, number>();
    for (const sample of samples) {
      const key = sample.scopeKey;
      scopes.set(key, (scopes.get(key) ?? 0) + 1);
    }
    const filtered = scopeKey ? features.filter((feature) => feature.scopeKey === scopeKey) : features;
    return {
      totalSamples: samples.length,
      byScope: [...scopes.entries()].map(([scope, count]) => ({ scopeKey: scope, samples: count })).sort((a, b) => b.samples - a.samples),
      minSamples,
      maxSamples,
      minConfidence,
      goal: String(config.goal ?? 'natural'),
      features: filtered.slice().sort((a, b) => b.generatedAt - a.generatedAt).map(publicFeature),
    };
  }

  async function runLearning(scopeKey: string): Promise<Record<string, unknown>> {
    if (!writable()) return { ok: false, message: '人格学习已停用。' };
    if (learning.has(scopeKey)) {
      return { ok: false, message: `群 ${scopeKey} 正在学习，请等待上一轮结束再试。` };
    }
    learning.add(scopeKey);
    try {
      return await runLearningInner(scopeKey);
    } finally {
      learning.delete(scopeKey);
    }
  }

  async function runLearningInner(scopeKey: string): Promise<Record<string, unknown>> {
    const target = scopeTarget(scopeKey);
    if (!target) return { ok: false, message: '请选择合法的群聊作用域（形如 qq:group:123）。' };
    const pickedAll = scopeSamples(scopeKey);
    const picked = stratifiedSample(pickedAll, maxSamples);
    if (picked.length < minSamples) {
      return { ok: false, message: `样本不足（当前 ${picked.length}/${minSamples}），先在这个群多聊几句再试。` };
    }
    const llm = ctx.get('llm');
    if (!llm) return { ok: false, message: '没有可用的 LLM 服务，无法学习风格；请先配置学习/蒸馏模型。' };
    const controller = new AbortController();
    activeLearnControllers.set(scopeKey, controller);
    const timer = setTimeout(() => controller.abort(new Error('学习超时（45s）')), LEARNING_TIMEOUT_MS);
    timer.unref?.();
    try {
      const profile = await analyzeStyle(llm, picked, goal, config.model as ModelSlotValue, controller.signal);
      if (controller.signal.aborted || !writable()) return { ok: false, message: '本次学习已取消。' };
      if (!profile) return { ok: false, message: '风格归纳失败（模型输出不是合法 JSON），本次未保存特征。' };
      if (profile.confidence < minConfidence) {
        return { ok: false, message: `风格置信度 ${profile.confidence.toFixed(2)} 低于阈值 ${minConfidence}，本次未保存特征。` };
      }
      const candidate = await generateCandidate(llm, profile, goal, config.model as ModelSlotValue, controller.signal);
      if (controller.signal.aborted || !writable()) return { ok: false, message: '本次学习已取消。' };
      if (!candidate) return { ok: false, message: '候选生成失败（模型输出不是合法 JSON），本次未保存特征。' };
      if (candidate.confidence < minConfidence) {
        return { ok: false, message: `候选置信度 ${candidate.confidence.toFixed(2)} 低于阈值 ${minConfidence}，本次未保存特征。` };
      }
      const review = await reviewCandidate(llm, profile, candidate, config.model as ModelSlotValue, controller.signal);
      if (controller.signal.aborted || !writable()) return { ok: false, message: '本次学习已取消。' };
      if (!review || !review.approve) {
        return { ok: false, message: `独立审查未通过：${review?.reason ?? '审查输出不合法'}（fail-closed）。` };
      }
      const feature: LearnedFeature = {
        id: `feature-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        scopeKey,
        goal,
        confidence: Number(candidate.confidence.toFixed(4)),
        profile,
        candidateBlock: candidate.block,
        candidateSummary: candidate.summary,
        review: review.reason,
        examples: pickedAll.slice(-3).map((sample) => sample.text.slice(0, 120)),
        sampleCount: pickedAll.length,
        generatedAt: Date.now(),
      };
      features.push(feature);
      if (features.length > MAX_FEATURES) features = features.slice(-MAX_FEATURES);
      saveFeatures();
      return { ok: true, message: '已提炼风格特征，等待你生成演化提案。', feature: publicFeature(feature) };
    } catch (error) {
      console.error('[ext-persona-learn] learning failed', error);
      return { ok: false, message: '特征学习失败，请检查模型配置或稍后重试。' };
    } finally {
      clearTimeout(timer);
      activeLearnControllers.delete(scopeKey);
    }
  }

  async function proposeFeature(featureId: string, personaId?: string): Promise<Record<string, unknown>> {
    if (!writable()) return { ok: false, message: '人格学习已停用。' };
    const feature = features.find((item) => item.id === featureId);
    if (!feature) return { ok: false, message: '找不到该特征，可能已过期；请重新学习。' };
    try {
      const input = {
        block: feature.candidateBlock,
        goal: feature.goal,
        profile: feature.profile,
        confidence: feature.confidence,
        review: feature.review,
        ...(personaId ? { personaId } : {}),
      };
      const result = await new Promise<string>((resolve) => {
        let settled = false;
        const finish = (value: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => finish('EVOLVE_UNAVAILABLE'), 2500);
        timer.unref?.();
        ctx.emit('persona/evolution-submit', { input, reply: finish });
      });
      if (result === 'EVOLVE_UNAVAILABLE') {
        return { ok: false, message: '提交提案失败，请确认人格演化插件已启用后重试。' };
      }
      if (!result.includes('候选已登记')) {
        return { ok: false, message: result || '提交提案失败：人格演化插件返回了空结果。' };
      }
      return { ok: true, message: '已提交人格演化提案，等待审批（当前人设未修改）。', result };
    } catch (error) {
      console.error('[ext-persona-learn] propose failed', error);
      return { ok: false, message: '提交提案失败，请确认人格演化插件已启用后重试。' };
    }
  }

  // 公开 Tool（不注入上下文；供同仓库扩展页/其他插件通过公开契约协作）。
  ctx.pipeline.registerTool({
    name: 'persona_learn_summary',
    scope: 'all',
    adminOnly: true,
    description: '人格学习摘要（内部/控制台）',
    parameters: { type: 'object', properties: { scopeKey: { type: 'string' } } },
    async execute(args) {
      return JSON.stringify(summaryPayload(typeof args?.scopeKey === 'string' ? args.scopeKey : undefined));
    },
  });
  ctx.pipeline.registerTool({
    name: 'persona_learn_run',
    scope: 'all',
    adminOnly: true,
    description: '按作用域触发一次人格特征学习（内部/控制台）',
    parameters: { type: 'object', required: ['scopeKey'], properties: { scopeKey: { type: 'string' } } },
    async execute(args) {
      return JSON.stringify(await runLearning(String(args?.scopeKey ?? '')));
    },
  });
  ctx.pipeline.registerTool({
    name: 'persona_learn_propose',
    scope: 'all',
    adminOnly: true,
    description: '将学习特征提交为人格演化提案（内部/控制台）',
    parameters: { type: 'object', required: ['featureId'], properties: { featureId: { type: 'string' } } },
    async execute(args) {
      return JSON.stringify(await proposeFeature(
        String(args?.featureId ?? ''),
        typeof args?.personaId === 'string' ? args.personaId : undefined,
      ));
    },
  });

  ctx.pipeline.registerTool({
    name: 'persona_learn',
    slashCommand: 'persona-learn',
    scope: 'all',
    adminOnly: true,
    timeoutMs: 60_000,
    description: '人格自学习：/persona-learn status|run|clear（采样后生成候选，仍走 persona-evolve 审批）',
    parameters: { type: 'object', properties: { input: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }: { event?: UnifiedMessageEvent }) {
      const raw = String(args?.input ?? '').trim();
      const [sub = 'status'] = raw.split(/\s+/);
      if (sub === 'clear') {
        if (!event) return '人格学习清理需要在具体会话里执行。';
        const scopeKey = scopeKeyOf(event);
        if (!scopeTarget(scopeKey)) return '请在群聊中执行。';
        const removed = clearSamples(scopeKey).removed ?? 0;
        return `已清空当前会话（${scopeKey}）的 ${removed} 条人格学习样本。`;
      }
      if (sub === 'status') {
        const groups = new Set(samples.map((s) => s.scopeKey)).size;
        const users = new Set(samples.map((s) => s.userId)).size;
        return `人格学习样本：${samples.length} 条（${groups} 个群 / ${users} 个用户）。\n生成特征：/persona-learn run`;
      }
      if (sub !== 'run') return '用法：/persona-learn status|run|clear';
      if (!event) return '人格学习需要在具体会话里执行。';
      if (event.chatType !== 'group') return '人格学习仅采样群聊，请在群聊中执行。';
      const result = await runLearning(scopeKeyOf(event));
      return String(result.message ?? '学习完成。') + (result.ok ? `\n特征 ID：${(result.feature as { id?: string } | undefined)?.id ?? '-'}` : '');
    },
  });

  const clearSamples = (scopeKey?: string): Record<string, unknown> => {
    if (!writable()) return { ok: false, message: '人格学习已停用。' };
    const before = samples.length;
    samples = scopeKey
      ? samples.filter((sample) => sample.scopeKey !== scopeKey)
      : [];
    if (scopeKey) {
      for (const key of [...seen]) {
        if (key.startsWith(`mid:${scopeKey}:`)) seen.delete(key);
      }
    } else {
      seen.clear();
    }
    saveSamples();
    return { ok: true, removed: before - samples.length, ...summaryPayload(scopeKey) };
  };

  const deleteFeature = (featureId: string): Record<string, unknown> => {
    if (!writable()) return { ok: false, message: '人格学习已停用。' };
    const before = features.length;
    features = features.filter((feature) => feature.id !== featureId);
    if (features.length !== before) saveFeatures();
    return { ok: features.length !== before, removed: before - features.length, ...summaryPayload() };
  };

  // 跨插件控制面：ext-persona-evolve 的 /learn/* 代理与 persona-center 使用它，
  // 不直接 import 本插件源码；未启用时由 evolve 做友好降级。
  ctx.on('persona/learn-control', (req) => {
    const reply = req.reply;
    try {
      if (req.op === 'summary') {
        reply({ ok: true, ...summaryPayload(typeof req.scopeKey === 'string' ? req.scopeKey : undefined) });
        return;
      }
      if (req.op === 'learn') {
        void runLearning(String(req.scopeKey ?? '')).then(reply).catch((error: unknown) => {
          reply({ ok: false, message: error instanceof Error ? error.message : '学习失败' });
        });
        return;
      }
      if (req.op === 'propose') {
        void proposeFeature(String(req.featureId ?? ''), typeof req.personaId === 'string' ? req.personaId : undefined)
          .then(reply)
          .catch((error: unknown) => reply({ ok: false, message: error instanceof Error ? error.message : '提案失败' }));
        return;
      }
      if (req.op === 'clear-samples') {
        reply(clearSamples(typeof req.scopeKey === 'string' ? req.scopeKey : undefined));
        return;
      }
      if (req.op === 'delete-feature') {
        reply(deleteFeature(String(req.featureId ?? '')));
        return;
      }
      reply({ ok: false, message: '未知的 persona/learn-control 操作。' });
    } catch (error) {
      reply({ ok: false, message: error instanceof Error ? error.message : '人格学习操作失败' });
    }
  });

  const webui = ctx.get('webui') as WebuiService | undefined;
  if (webui) {
    const route = (method: string, subPath: string, handler: (req: WebuiRequest) => unknown): void => {
      webui.registerRoute(name, method, subPath, async (req, res: WebuiResponse) => {
        try {
          return await handler(req);
        } catch {
          const message = '人格学习操作失败，请稍后重试；若持续失败请查看服务端日志。';
          if (res?.writeHead) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end?.(JSON.stringify({ ok: false, error: message }));
            return;
          }
          return { ok: false, error: message };
        }
      });
    };
    route('GET', '/summary', (req) => ({
      ok: true,
      ...summaryPayload(typeof req.query?.scopeKey === 'string' ? req.query.scopeKey : undefined),
    }));
    route('POST', '/learn', async (req) => {
      const scopeKey = String(req.body?.scopeKey ?? '').trim();
      if (!SCOPE_RE.test(scopeKey)) return { ok: false, error: '请提供合法的群聊作用域，例如 qq:group:123。' };
      return runLearning(scopeKey);
    });
    route('POST', '/propose', async (req) => {
      const featureId = String(req.body?.featureId ?? '').trim();
      if (!featureId) return { ok: false, error: '请提供 featureId。' };
      return proposeFeature(featureId, typeof req.body?.personaId === 'string' ? req.body.personaId : undefined);
    });
  }
}
