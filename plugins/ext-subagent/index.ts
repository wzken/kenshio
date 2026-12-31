import { definePlugin, snapshotToolEvent } from '#kenshio/sdk';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import type { JobHandle, WebuiRequest } from '#kenshio/sdk';
import { Context, scopeKeyOf, writeJsonAtomic, type ChatMessage, type ChatType, type Decision, type ModelSlotValue, type PluginConfigSchema, type ToolSchema, type UnifiedMessageEvent } from '#kenshio/sdk';
import { setupBackground, backgroundSchema } from './background.ts';
import { isPrivilegedTool, isRecursiveTool, sendRouteError } from './tool-policy.ts';

export const { name, inject, apply, packageId } = definePlugin('ext-subagent', { required: ['pipeline', 'llm', 'webui'], optional: ['jobs'] }, setup);
export const schema: PluginConfigSchema = {
  title: '子代理编排器',
  fields: {
    maxTurns: { type: 'number', label: '最大工具循环轮数', default: 4 },
    timeoutMs: { type: 'number', label: '子代理总超时 (ms)', default: 45000 },
    allowPrivilegedTools: { type: 'boolean', label: '允许子代理调用特权工具（evolve/ops/config/lifecycle，默认关闭）', default: false },
    enableDynamicAgent: { type: 'boolean', label: '启用按需动态子代理 spawn_subagent', default: false },
    ...backgroundSchema,
    maxConcurrentPerSession: {
      type: 'number',
      label: '每会话并发子代理数（1..8）',
      default: 3,
      slider: { min: 1, max: 8, step: 1 },
    },
  },
};

export interface SubAgentConfig {
  id: string; name: string; description: string; prompt: string; model?: ModelSlotValue;
  allowedTools: string[]; triggers: string[]; maxTurns?: number; timeoutMs?: number; maxToolCalls?: number;
  scope?: 'all' | 'group' | 'private'; adminOnly?: boolean; resident?: boolean; enabled: boolean; updatedAt?: number;
}

export interface SubAgentHistoryEntry {
  runId: string;
  agentId: string;
  agentName: string;
  kind: 'delegate' | 'test';
  startedAt: number;
  durationMs: number;
  turnsUsed: number;
  ok: boolean;
  text: string;
  error?: string;
  toolLog: Array<{ name: string; ok: boolean; output: string }>;
}

export const MAX_HISTORY = 100;
const MAX_PROMPT_CHARS = 32_000;
const MAX_AGENTS = 32;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const MAX_TIMEOUT_MS = 600_000;
const GLOBAL_QUEUE_BUCKET = '__global__';

export interface SubAgentRunResult {
  text: string;
  turnsUsed: number;
  toolLog: Array<{ name: string; ok: boolean; output: string }>;
  images?: string[];
  files?: Array<{ file: string; name?: string }>;
}

export interface BackgroundRun {
  job: JobHandle;
  policy: (signal: AbortSignal) => Promise<Set<string> | undefined>;
  onTurn(turn: number): void;
  onTool(entry: SubAgentRunResult['toolLog'][number]): void;
  takeInput?: (closing: boolean) => string[];
}

interface QueueJob {
  controller: AbortController;
  bucket: string;
  timer?: ReturnType<typeof setTimeout>;
  state: 'queued' | 'running' | 'done';
  run: (controller: AbortController) => Promise<SubAgentRunResult>;
  resolve: (value: SubAgentRunResult) => void;
  reject: (error: unknown) => void;
}

interface QueueBucket {
  active: number;
  jobs: QueueJob[];
}

/** 工具结果进入子代理上下文前统一首尾截断，避免单次工具输出撑爆上下文。 */
function clipToolOutput(text: string): string {
  const value = String(text ?? '');
  if (value.length <= MAX_TOOL_OUTPUT_CHARS) return value;
  const marker = `\n…（中间省略 ${value.length - MAX_TOOL_OUTPUT_CHARS} 字）…\n`;
  const head = Math.ceil((MAX_TOOL_OUTPUT_CHARS - marker.length) * 0.6);
  const tail = MAX_TOOL_OUTPUT_CHARS - marker.length - head;
  return `${value.slice(0, head)}${marker}${value.slice(-tail)}`;
}

export const sanitizeAgentId = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'agent';
function normalizeAgent(raw: unknown): SubAgentConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const id = sanitizeAgentId(String(item.id ?? item.name ?? ''));
  if (!id) return undefined;
  const maxTurnsRaw = Number(item.maxTurns);
  const maxTurns = Number.isFinite(maxTurnsRaw) ? Math.max(1, Math.min(12, Math.floor(maxTurnsRaw))) : undefined;
  return {
    id,
    name: String(item.name ?? id).slice(0, 64),
    description: String(item.description ?? item.name ?? id).slice(0, 200),
    prompt: String(item.prompt ?? '').slice(0, MAX_PROMPT_CHARS),
    ...(item.model && typeof item.model === 'object' && typeof (item.model as ModelSlotValue).uid === 'string' ? { model: item.model as ModelSlotValue } : {}),
    allowedTools: Array.isArray(item.allowedTools) ? [...new Set(item.allowedTools.map((x) => String(x)).filter((t) => t && !isRecursiveTool(t)))] : [],
    triggers: Array.isArray(item.triggers) ? item.triggers.map((x) => String(x).trim()).filter(Boolean).slice(0, 32) : [],
    ...(maxTurns ? { maxTurns } : {}),
    ...(Number.isInteger(item.timeoutMs) ? { timeoutMs: Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(item.timeoutMs))) } : {}),
    ...(Number.isInteger(item.maxToolCalls) ? { maxToolCalls: Math.max(0, Math.min(40, Number(item.maxToolCalls))) } : {}),
    scope: item.scope === 'group' || item.scope === 'private' ? item.scope : 'all',
    adminOnly: Boolean(item.adminOnly), resident: Boolean(item.resident),
    enabled: item.enabled !== false,
    ...(typeof item.updatedAt === 'number' ? { updatedAt: item.updatedAt } : {}),
  };
}

function normalizeHistoryEntry(raw: unknown): SubAgentHistoryEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const runId = String(item.runId ?? '');
  const agentId = String(item.agentId ?? '');
  if (!runId || !agentId) return undefined;
  return {
    runId: runId.slice(0, 80),
    agentId: sanitizeAgentId(agentId),
    agentName: String(item.agentName ?? agentId).slice(0, 64),
    kind: item.kind === 'test' ? 'test' : 'delegate',
    startedAt: Number(item.startedAt) || 0,
    durationMs: Math.max(0, Number(item.durationMs) || 0),
    turnsUsed: Math.max(0, Number(item.turnsUsed) || 0),
    ok: item.ok === true,
    text: String(item.text ?? '').slice(0, 800),
    ...(typeof item.error === 'string' && item.error ? { error: item.error.slice(0, 500) } : {}),
    toolLog: Array.isArray(item.toolLog)
      ? item.toolLog.filter((log): log is Record<string, unknown> => Boolean(log) && typeof log === 'object').slice(0, 40).map((log) => ({
          name: String(log.name ?? '').slice(0, 80),
          ok: log.ok !== false,
          output: String(log.output ?? '').slice(0, 200),
        }))
      : [],
  };
}
function setup(ctx: Context, config: Record<string, unknown> = {}) {
  const defaultMaxTurns = Math.max(1, Math.min(12, Number(config.maxTurns) || 4));
  const privilegedAllowed = config.allowPrivilegedTools === true;
  const dynamicAgentEnabled = config.enableDynamicAgent === true;
  const concurrencyRaw = Number(config.maxConcurrentPerSession ?? 3);
  const maxConcurrentPerSession = Number.isFinite(concurrencyRaw)
    ? Math.max(1, Math.min(8, Math.floor(concurrencyRaw)))
    : 3;
  const timeoutRaw = Number(config.timeoutMs ?? 45_000);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutRaw)))
    : 45_000;
  const cfgText = (k: string): string => (typeof config[k] === 'string' ? String(config[k]) : '');
  const dataDir = cfgText('__dataDir') || cfgText('dataDir') || ctx.get('storage')?.pluginDataDir(name) || path.resolve('data', 'plugin-data', name);
  const dataFile = path.join(dataDir, 'agents.json');
  const historyFile = path.join(dataDir, 'history.json');

  const loadAgents = (): SubAgentConfig[] => {
    try {
      const parsed = fs.existsSync(dataFile) ? (JSON.parse(fs.readFileSync(dataFile, 'utf8')) as unknown) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeAgent).filter((agent): agent is SubAgentConfig => Boolean(agent));
    } catch {
      return [];
    }
  };
  const loadHistory = (): SubAgentHistoryEntry[] => {
    try {
      const parsed = fs.existsSync(historyFile) ? (JSON.parse(fs.readFileSync(historyFile, 'utf8')) as unknown) : [];
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeHistoryEntry).filter((item): item is SubAgentHistoryEntry => Boolean(item)).slice(0, MAX_HISTORY);
    } catch {
      return [];
    }
  };

  const agents: SubAgentConfig[] = loadAgents();
  const history: SubAgentHistoryEntry[] = loadHistory();
  const saveAgents = () => writeJsonAtomic(dataFile, agents);
  const saveHistory = () => {
    try { writeJsonAtomic(historyFile, history.slice(0, MAX_HISTORY)); } catch { /* 历史是旁路，写失败不阻断执行 */ }
  };
  const recordHistory = (entry: SubAgentHistoryEntry): void => {
    history.unshift(entry);
    history.splice(MAX_HISTORY);
    saveHistory();
  };

  const toolDisposers: (() => void)[] = [];
  const activeControllers = new Set<AbortController>();
  const controllerLinks = new Map<AbortController, { parent?: AbortSignal; onAbort?: () => void }>();
  const activeRuns = new Map<string, { controller: AbortController; kind: 'delegate' | 'test'; agentId: string; startedAt: number }>();
  const queueBuckets = new Map<string, QueueBucket>();
  const disposeTools = () => { while (toolDisposers.length) toolDisposers.pop()?.(); };

  /** 把父工具 signal 链接到自己的 controller，并登记到卸载 abort 集合。 */
  const linkController = (parent?: AbortSignal): AbortController => {
    const controller = new AbortController();
    if (parent) {
      if (parent.aborted) {
        controller.abort(parent.reason);
      } else {
        const onAbort = () => controller.abort(parent.reason);
        parent.addEventListener('abort', onAbort, { once: true });
        controllerLinks.set(controller, { parent, onAbort });
      }
    }
    activeControllers.add(controller);
    return controller;
  };
  const releaseController = (controller: AbortController): void => {
    const link = controllerLinks.get(controller);
    if (link?.parent && link.onAbort) link.parent.removeEventListener('abort', link.onAbort);
    controllerLinks.delete(controller);
    activeControllers.delete(controller);
  };

  const resolveSubTools = async (agent: SubAgentConfig, event?: UnifiedMessageEvent, background?: { run: BackgroundRun; signal: AbortSignal }): Promise<{ schemas: ToolSchema[]; visible: Set<string> }> => {
    const ceiling = event && snapshotToolEvent(event).allowedTools;
    const allowed = new Set((agent.allowedTools ?? []).map(String).filter(t => t && !isRecursiveTool(t) && (!ceiling || ceiling.includes(t))));
    let sessionAllowed: Set<string> | undefined;
    if (background) {
      sessionAllowed = await background.run.policy(background.signal);
    } else if (event) {
      const decision: Decision = { decidedBy: {} };
      const halted = await ctx.pipeline.runTurnRules({
        event,
        decision,
        contextSlots: {},
        tools: [],
        history: [],
      });
      if (halted || decision.abort) return { schemas: [], visible: new Set() };
      if (Array.isArray(decision.allowedTools)) {
        sessionAllowed = new Set(decision.allowedTools);
      }
    }
    const auth = ctx.get('auth') as { isAdmin?: (e: UnifiedMessageEvent) => boolean } | undefined;
    let admin = false;
    try {
      admin = Boolean(event && auth?.isAdmin?.(event));
    } catch {
      // 权限服务异常时按普通成员处理；adminOnly 工具继续 fail-closed。
      admin = false;
    }
    const schemas: ToolSchema[] = [], visible = new Set<string>();
    for (const info of ctx.pipeline.listTools()) {
      if (info.spec.slashOnly) continue;
      if (isRecursiveTool(info.name) || isRecursiveTool(info.spec.name)) continue;
      if ((background || !privilegedAllowed) && (isPrivilegedTool(info.name) || isPrivilegedTool(info.spec.name))) continue;
      if (info.policy?.enabled === false) continue;
      if (!allowed.has(info.name) || (sessionAllowed && !sessionAllowed.has(info.name))) continue;
      const effScope = info.policy?.scope ?? info.spec.scope ?? 'all';
      if (event?.chatType && effScope !== 'all' && effScope !== event.chatType) continue;
      const effAdmin = info.policy?.adminOnly ?? info.spec.adminOnly ?? false;
      // fail-closed：没有 event 或 auth 服务不可用时，绝不向子代理暴露 adminOnly 工具。
      if (effAdmin && (background || !admin)) continue;
      schemas.push({ name: info.name, description: info.spec.description, parameters: info.spec.parameters });
      visible.add(info.name);
    }
    schemas.sort((a, b) => a.name.localeCompare(b.name));
    return { schemas, visible };
  };

  const runSubAgent = async (agent: SubAgentConfig, taskText: string, event: UnifiedMessageEvent | undefined, signal: AbortSignal, runId: string, background?: BackgroundRun): Promise<SubAgentRunResult> => {
    const maxTurns = Math.max(1, Math.min(12, Number(agent.maxTurns ?? defaultMaxTurns) || defaultMaxTurns));
    const live = () => resolveSubTools(agent, event, background && { run: background, signal });
    const { schemas, visible } = await live();
    const messages: ChatMessage[] = [{ role: 'user', content: taskText }];
    const toolLog: { name: string; ok: boolean; output: string }[] = [];
    // 需要沙箱/工作区的子代理默认走「代码与分析」角色；未绑定时路由器自动回退 chat 链。
    const codingTask =
      !agent.model?.uid &&
      (agent.allowedTools ?? []).some((tool) => tool === 'sandbox_exec' || tool.startsWith('workspace_'));
    // 子代理工具产出的附件与主回合使用同一套 ReplyContent 回传通道：
    // 这里只做去重与上限收敛，真正的投递限流由 reason-loop 的 outbound 队列负责。
    const images: string[] = [];
    const files: Array<{ file: string; name?: string }> = [];
    let finalText = '', turnsUsed = 0;
    let callsLeft = agent.maxToolCalls ?? 40;
    const sessionId = `subagent:${agent.id}:${runId}`;

    for (let turn = 0; turn < maxTurns; turn++) {
      signal.throwIfAborted();
      if (background && turn > 0) await background.policy(signal);
      const isLast = turn === maxTurns - 1 || callsLeft === 0;
      for (const input of background?.takeInput?.(isLast) ?? []) messages.push({ role: 'user', content: input });
      const turnTools = schemas.length > 0 ? schemas : undefined;
      // 跨厂商协议兼容：收尾指令必须是 user，不能把 system 插到对话中段。
      if (isLast && turnsUsed > 0) messages.push({ role: 'user', content: '工具调用轮次已达上限，请直接汇总最终结论，不要再调用工具。' });
      const res = await ctx.llm.chat({
        model: agent.model?.uid ? agent.model : undefined,
        task: codingTask ? 'coding' : 'chat', sessionId, callerId: 'ext-subagent', botId: event?.platform,
        ...(background ? { priority: 'background' as const } : {}),
        systemPrompt: agent.prompt, messages, tools: turnTools, signal,
        ...(isLast && turnTools ? { toolChoice: 'none' as const } : {}),
      });
      turnsUsed++;
      background?.onTurn(turnsUsed);
      signal.throwIfAborted();
      if (res.text?.trim()) finalText = res.text.trim();
      const calls = !isLast && turnTools && res.finishReason !== 'length' ? res.toolCalls ?? [] : [];
      if (!calls.length) {
        finalText = res.text || finalText;
        const more = background?.takeInput?.(true) ?? [];
        if (!isLast && more.length) {
          messages.push({ role: 'assistant', content: finalText });
          for (const content of more) messages.push({ role: 'user', content });
          continue;
        }
        break;
      }
      messages.push({ role: 'assistant', content: res.text || '', toolCalls: calls });
      for (const tc of calls) {
        if (signal?.aborted) throw new Error('子代理执行已中止');
        let out: string, ok = true;
        if (callsLeft === 0) { ok = false; out = '本次任务的工具预算已用完'; }
        else if (isRecursiveTool(tc.name)) { ok = false; out = `拒绝执行 "${tc.name}"：禁止子代理递归调用委派或动态子代理工具。`; }
        else if (!visible.has(tc.name) || !(await live()).visible.has(tc.name)) { ok = false; out = `拒绝执行 "${tc.name}"：工具未授权或当前会话无权调用。`; }
        else if (tc.parseError || !tc.args || typeof tc.args !== 'object' || Array.isArray(tc.args)) {
          ok = false;
          out = '工具参数必须是合法 JSON 对象，本次调用未执行。';
        }
        else {
          try {
            if (!event) throw new Error('缺少会话上下文，已拒绝执行工具');
            // 走完整权限链并把父 signal 透传下去，/stop 与超时能取消子工具。
            callsLeft--;
            const raw = await ctx.pipeline.runTool(tc.name, tc.args, event, signal);
            if (typeof raw === 'string') {
              out = raw;
            } else {
              out = String(raw.text ?? '').trim() || '已完成。';
              const rawImages = Array.isArray(raw.images) ? raw.images : [];
              for (const image of rawImages) {
                if (typeof image !== 'string' || !image.trim()) continue;
                if (images.length >= 1) break;
                if (!images.includes(image)) images.push(image);
              }
              const rawFiles = Array.isArray(raw.files) ? raw.files : [];
              for (const item of rawFiles) {
                if (files.length >= 3) break;
                const file = typeof item?.file === 'string' ? item.file.trim() : '';
                if (!file || files.some((entry) => entry.file === file)) continue;
                files.push({ file, ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}) });
              }
            }
          }
          catch (err) { ok = false; out = `工具 "${tc.name}" 执行失败: ${errorText(err)}`; }
        }
        const clipped = clipToolOutput(out);
        const entry = { name: tc.name, ok, output: clipped.slice(0, 200) };
        if (toolLog.length < 40) toolLog.push(entry);
        background?.onTool(entry);
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: clipped });
      }
    }
    return {
      text: finalText || '(子代理未返回文本结果)',
      turnsUsed,
      toolLog,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
    };
  };

  const queuedCount = (): number => {
    let total = 0;
    for (const bucket of queueBuckets.values()) total += bucket.jobs.length;
    return total;
  };

  const pumpQueue = (bucketName: string): void => {
    const bucket = queueBuckets.get(bucketName);
    if (!bucket) return;
    while (bucket.active < maxConcurrentPerSession && bucket.jobs.length > 0) {
      const job = bucket.jobs.shift()!;
      if (job.state !== 'queued') continue;
      job.state = 'running';
      bucket.active += 1;
      void job.run(job.controller).then(
        (value) => finishJob(job, value),
        (error: unknown) => finishJob(job, undefined, error),
      );
    }
  };

  const finishJob = (job: QueueJob, value?: SubAgentRunResult, error?: unknown): void => {
    if (job.state === 'done') return;
    const wasRunning = job.state === 'running';
    job.state = 'done';
    clearTimeout(job.timer);
    const bucket = queueBuckets.get(job.bucket);
    if (bucket) {
      if (wasRunning) bucket.active = Math.max(0, bucket.active - 1);
      else bucket.jobs = bucket.jobs.filter((item) => item !== job);
    }
    releaseController(job.controller);
    if (error !== undefined) job.reject(error);
    else job.resolve(value as SubAgentRunResult);
    pumpQueue(job.bucket);
    const current = queueBuckets.get(job.bucket);
    if (current && current.active === 0 && current.jobs.length === 0) queueBuckets.delete(job.bucket);
  };

  /** 所有子代理执行统一入队；timeout 从入队开始计时，父 signal 取消时排队项立即出队。 */
  const scheduleRun = (
    bucketName: string,
    run: (controller: AbortController) => Promise<SubAgentRunResult>,
    parent?: AbortSignal,
    deadlineMs?: number,
  ): Promise<SubAgentRunResult> => new Promise((resolve, reject) => {
    const controller = linkController(parent);
    if (controller.signal.aborted) {
      releaseController(controller);
      reject(controller.signal.reason);
      return;
    }
    const job: QueueJob = {
      controller,
      bucket: bucketName,
      timer: deadlineMs === undefined ? undefined : setTimeout(
        () => controller.abort(new Error(`子代理执行超时（${deadlineMs}ms，含排队等待）`)),
        deadlineMs,
      ),
      state: 'queued',
      run: AsyncLocalStorage.bind(run),
      resolve,
      reject,
    };
    controller.signal.addEventListener('abort', () => {
      if (job.state === 'queued') finishJob(job, undefined, controller.signal.reason);
    }, { once: true });
    let bucket = queueBuckets.get(bucketName);
    if (!bucket) {
      bucket = { active: 0, jobs: [] };
      queueBuckets.set(bucketName, bucket);
    }
    bucket.jobs.push(job);
    pumpQueue(bucketName);
  });

  const executeScheduled = async (
    agent: SubAgentConfig,
    taskText: string,
    event: UnifiedMessageEvent | undefined,
    signal: AbortSignal | undefined,
    runId: string,
    kind: 'delegate' | 'test',
  ): Promise<SubAgentRunResult> => {
    const startedAt = Date.now();
    const bucket = event ? scopeKeyOf(event) : GLOBAL_QUEUE_BUCKET;
    try {
      const result = await scheduleRun(bucket, async (runController) => {
        if (runController.signal.aborted) throw runController.signal.reason;
        activeRuns.set(runId, { controller: runController, kind, agentId: agent.id, startedAt });
        const value = await runSubAgent(agent, taskText, event, runController.signal, runId);
        if (runController.signal.aborted) throw runController.signal.reason;
        return value;
      }, signal, Math.min(agent.timeoutMs ?? timeoutMs, timeoutMs));
      recordHistory({
        runId, agentId: agent.id, agentName: agent.name, kind, startedAt,
        durationMs: Date.now() - startedAt, turnsUsed: result.turnsUsed, ok: true,
        text: result.text.slice(0, 800), toolLog: result.toolLog,
      });
      return result;
    } catch (error) {
      recordHistory({
        runId, agentId: agent.id, agentName: agent.name, kind, startedAt,
        durationMs: Date.now() - startedAt, turnsUsed: 0, ok: false, text: '',
        error: errorText(error), toolLog: [],
      });
      throw error;
    } finally {
      activeRuns.delete(runId);
    }
  };

  const executeDynamic = async (
    args: Record<string, unknown>,
    event: UnifiedMessageEvent | undefined,
    signal: AbortSignal,
  ): Promise<string | { text: string; images?: string[]; files?: Array<{ file: string; name?: string }> }> => {
    const task = String(args.task ?? '').trim();
    if (!task) throw new Error('task 不能为空');
    if (task.length > MAX_PROMPT_CHARS) throw new Error(`task 过长（上限 ${MAX_PROMPT_CHARS} 字）`);
    const rolePrompt = typeof args.rolePrompt === 'string'
      ? args.rolePrompt.trim().slice(0, MAX_PROMPT_CHARS)
      : '';
    const requested = Array.isArray(args.allowedTools)
      ? [...new Set(args.allowedTools.map((item) => String(item)).filter(Boolean))]
      : ctx.pipeline.listTools()
          .map((tool) => tool.name)
          .filter((tool) => !isRecursiveTool(tool) && (privilegedAllowed || !isPrivilegedTool(tool)));
    const maxTurnsRaw = Number(args.maxTurns);
    const agent: SubAgentConfig = {
      id: 'dynamic',
      name: '动态子代理',
      description: '按当前请求临时创建的通用子代理',
      prompt: rolePrompt || '你是一个按需子代理。只完成本次任务，输出简洁、可验证的结论。',
      allowedTools: requested.filter((tool) => !isRecursiveTool(tool) && (privilegedAllowed || !isPrivilegedTool(tool))),
      triggers: [],
      ...(Number.isFinite(maxTurnsRaw) ? { maxTurns: Math.max(1, Math.min(12, Math.floor(maxTurnsRaw))) } : {}),
      enabled: true,
    };
    const runId = crypto.randomUUID();
    const result = await executeScheduled(agent, task, event, signal, runId, 'delegate');
    return result.images || result.files
      ? {
          text: result.text,
          ...(result.images ? { images: result.images } : {}),
          ...(result.files ? { files: result.files } : {}),
        }
      : result.text;
  };

  const rebuildTools = () => {
    disposeTools();
    for (const agent of agents) {
      if (!agent.enabled) continue;
      toolDisposers.push(ctx.pipeline.registerTool({
        name: `delegate_${agent.id}`, description: agent.description || `委派给子代理: ${agent.name}`,
        triggers: Array.isArray(agent.triggers) ? agent.triggers.map((x) => String(x).trim()).filter(Boolean) : [],
        resident: Boolean(agent.resident), scope: agent.scope ?? 'all', adminOnly: Boolean(agent.adminOnly), timeoutMs,
        parameters: { type: 'object', properties: { task: { type: 'string', description: '委派任务内容' }, context: { type: 'string', description: '可选背景资料' } }, required: ['task'] },
        async execute(args, { event, signal }) {
          const task = String(args?.task || '').trim();
          const full = args?.context ? `${task}\n\n[补充资料]\n${String(args.context)}` : task;
          const runId = crypto.randomUUID();
          if (activeRuns.has(runId)) throw new Error('运行 ID 冲突，请重试');
          const result = await executeScheduled(agent, full || '请执行任务', event, signal, runId, 'delegate');
          // 直接把附件声明回给主回合的 reason-loop：它会与主代理产物合并、去重并统一限额。
          return result.images || result.files
            ? {
                text: result.text,
                ...(result.images ? { images: result.images } : {}),
                ...(result.files ? { files: result.files } : {}),
              }
            : result.text;
        },
      }));
    }
    if (dynamicAgentEnabled) {
      toolDisposers.push(ctx.pipeline.registerTool({
        name: 'spawn_subagent',
        description: '按需创建通用子代理并行研究或拆分任务；工具权限自动继承当前会话规则并过滤特权工具',
        triggers: ['子代理', '并行研究', '拆分任务', 'subagent'],
        resident: false,
        scope: 'all',
        timeoutMs,
        parameters: {
          type: 'object',
          properties: {
            task: { type: 'string', description: '要交给子代理完成的任务' },
            rolePrompt: { type: 'string', description: '可选角色/输出要求' },
            allowedTools: { type: 'array', items: { type: 'string' }, description: '可选工具白名单；省略时继承父会话允许的非递归工具' },
            maxTurns: { type: 'number', description: '可选工具循环轮数（1..12）' },
          },
          required: ['task'],
        },
        async execute(args, { event, signal }) {
          return executeDynamic(args as Record<string, unknown>, event, signal);
        },
      }));
    }
  };

  rebuildTools();
  const backgroundSettings = setupBackground(ctx, config, {
    findAgent: (id) => agents.find((agent) => agent.id === id),
    run: (agent, task, event, background, onStart) => scheduleRun(scopeKeyOf(event), (controller) => {
      onStart();
      return runSubAgent(agent, task, event, controller.signal, background.job.id, background);
    }, background.job.signal),
  });
  ctx.effect(() => () => {
    disposeTools();
    for (const ac of [...activeControllers]) {
      try { ac.abort(new Error('插件已卸载，子代理执行中止')); } catch { /* ignore */ }
    }
    activeControllers.clear();
    controllerLinks.clear();
    activeRuns.clear();
  });

  const delAgent = (req: WebuiRequest) => {
    const id = String(req.params?.id || req.query?.id || req.body?.id || ''), idx = agents.findIndex((a) => a.id === id);
    if (idx < 0) return { ok: false, error: '未找到子代理' };
    agents.splice(idx, 1); saveAgents(); rebuildTools(); return { ok: true };
  };

  ctx.webui.registerPage({ pluginName: name, title: '子代理编排', group: 'extension', icon: '🤖', view: 'subagent' });
  ctx.webui.registerRoute(name, 'POST', '/collaboration', async (req, res) => {
    const manager = ctx.get('pluginManager');
    const enabled = req.body?.enabled;
    if (!manager || !ctx.get('jobs')) return sendRouteError(res, 503, '请先启用后台任务服务');
    if (typeof enabled !== 'boolean') return sendRouteError(res, 400, '请明确选择是否开启协作');
    if (activeRuns.size || backgroundSettings().activeBackgroundCount || queuedCount()) return sendRouteError(res, 409, '请先等待当前任务结束');
    try {
      const key = 'ext-subagent/index.ts';
      const saved = manager.getConfigFields(key, ['enableBackgroundDelegation']);
      if ((saved.enableBackgroundDelegation === true) !== backgroundSettings().enableBackgroundDelegation) return sendRouteError(res, 409, '配置已改变，请先刷新');
      await manager.patchConfigFields(key, { enableBackgroundDelegation: enabled }, saved);
      return { ok: true };
    } catch { return sendRouteError(res, 409, '未能切换后台委托，请刷新并检查插件运行状态'); }
  });
  ctx.webui.registerRoute(name, 'GET', '/agents', () => ({
    agents, maxTurns: defaultMaxTurns, timeoutMs, running: activeRuns.size, queued: queuedCount(),
    enableDynamicAgent: dynamicAgentEnabled, maxConcurrentPerSession,
    ...backgroundSettings(),
    availableTools: ctx.pipeline.listTools().filter((t) => !isRecursiveTool(t.name) && (privilegedAllowed || !isPrivilegedTool(t.name))).map((t) => ({ name: t.name, plugin: t.plugin, description: t.spec.description, scope: t.policy?.scope ?? t.spec.scope ?? 'all', adminOnly: t.policy?.adminOnly ?? t.spec.adminOnly ?? false })),
  }));

  ctx.webui.registerRoute(name, 'POST', '/agents', (req, res) => {
    const b = req.body ?? {}, id = sanitizeAgentId(String(b.id || b.name || `sub_${Date.now()}`));
    const mode = String(b.mode ?? 'upsert');
    const idx = agents.findIndex((a) => a.id === id);
    if (mode === 'create' && idx >= 0) return sendRouteError(res, 409, `子代理 ID "${id}" 已存在，请换一个 ID`);
    if (idx < 0 && agents.length >= MAX_AGENTS) {
      return sendRouteError(res, 409, `子代理总数已达上限 ${MAX_AGENTS}，请先删除不再使用的代理`);
    }
    const prompt = String(b.prompt || '');
    if (prompt.length > MAX_PROMPT_CHARS) return sendRouteError(res, 400, `系统提示词过长（上限 ${MAX_PROMPT_CHARS} 字）`);
    const maxTurnsRaw = b.maxTurns !== undefined && b.maxTurns !== '' ? Number(b.maxTurns) : undefined;
    const duration = b.timeoutMs === undefined ? undefined : Number(b.timeoutMs);
    const calls = b.maxToolCalls === undefined ? undefined : Number(b.maxToolCalls);
    if (duration !== undefined && (!Number.isInteger(duration) || duration < 1000 || duration > MAX_TIMEOUT_MS)) return sendRouteError(res, 400, '超时时间为 1–600 秒');
    if (calls !== undefined && (!Number.isInteger(calls) || calls < 0 || calls > 40)) return sendRouteError(res, 400, '工具调用预算为 0–40 次');
    if (maxTurnsRaw !== undefined && (!Number.isInteger(maxTurnsRaw) || maxTurnsRaw < 1 || maxTurnsRaw > 12)) {
      return sendRouteError(res, 400, 'maxTurns 必须是 1..12 的整数');
    }
    const agent: SubAgentConfig = {
      id, name: String(b.name || id).slice(0, 64), description: String(b.description || b.name || id).slice(0, 200),
      prompt, model: b.model && typeof b.model === 'object' && 'uid' in (b.model as object) ? (b.model as ModelSlotValue) : undefined,
      allowedTools: Array.isArray(b.allowedTools) ? [...new Set<string>(b.allowedTools.map((x: unknown) => String(x)).filter((t: string) => t && !isRecursiveTool(t) && (privilegedAllowed || !isPrivilegedTool(t))))] : [],
      triggers: Array.isArray(b.triggers) ? b.triggers.map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 32) : [],
      maxTurns: maxTurnsRaw,
      timeoutMs: duration, maxToolCalls: calls,
      scope: b.scope === 'group' || b.scope === 'private' ? b.scope : 'all',
      adminOnly: Boolean(b.adminOnly), resident: Boolean(b.resident), enabled: b.enabled !== false, updatedAt: Date.now(),
    };
    if (idx >= 0) agents[idx] = agent; else agents.push(agent);
    saveAgents(); rebuildTools(); return { ok: true, agent };
  });
  for (const p of ['/agents', '/agents/:id']) ctx.webui.registerRoute(name, 'DELETE', p, delAgent);

  ctx.webui.registerRoute(name, 'GET', '/history', (req) => {
    const limit = Math.max(1, Math.min(MAX_HISTORY, Number(req.query?.limit) || MAX_HISTORY));
    return { history: history.slice(0, limit), max: MAX_HISTORY };
  });

  ctx.webui.registerRoute(name, 'POST', '/agents/:id/test', async (req, res) => {
    const agent = agents.find((a) => a.id === req.params?.id);
    if (!agent) return sendRouteError(res, 404, '未找到子代理');
    const b = req.body ?? {}, task = String(b.task || b.input || b.prompt || '').trim();
    if (!task) return sendRouteError(res, 400, '测试任务 task 不能为空');
    const chatType: ChatType = b.chatType === 'group' ? 'group' : 'private';
    const requestedRunId = typeof b.runId === 'string' ? b.runId.trim() : '';
    const runId = /^[a-zA-Z0-9-]{8,80}$/.test(requestedRunId) ? requestedRunId : crypto.randomUUID();
    if (activeRuns.has(runId)) return sendRouteError(res, 409, `运行 ID "${runId}" 正在执行，不能覆盖`);
    const startedAt = Date.now();
    // 禁止从 body 注入 senderId：否则任意管理员 UID 都能被写进合成事件，直接满足 ctx.auth.isAdmin
    const ev: UnifiedMessageEvent = { platform: 'webui', chatType, sessionId: `subagent-test:${agent.id}:${runId}`, senderId: 'webui-test', senderName: 'WebUI', isAtBot: true, isReplyToBot: false, text: task, synthetic: true, skipMemory: true, reply: async () => {} };
    try {
      const r = await executeScheduled(agent, task, ev, undefined, runId, 'test');
      return { ok: true, runId, result: r.text, turnsUsed: r.turnsUsed, toolLog: r.toolLog, durationMs: Date.now() - startedAt };
    } catch (err) {
      return { ok: false, runId, error: errorText(err), durationMs: Date.now() - startedAt };
    }
  });

  ctx.webui.registerRoute(name, 'POST', '/test/:runId/abort', (req, res) => {
    const runId = String(req.params?.runId ?? '');
    const run = activeRuns.get(runId);
    if (!run || run.kind !== 'test') return sendRouteError(res, 404, '未找到正在运行的试跑');
    run.controller.abort(new Error('试跑已取消'));
    return { ok: true, runId };
  });
}
const errorText = (e: unknown): string => e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e);
