import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WebuiRequest, WebuiResponse } from '../src/contracts.ts';
import { Context, writeJsonAtomic, type ChatMessage, type ChatType, type Decision, type ModelSlotValue, type PluginConfigSchema, type ToolSchema, type UnifiedMessageEvent } from '../src/contracts.ts';

export const name = 'ext-subagent';
export const inject = { required: ['pipeline', 'llm', 'webui'] };
export const schema: PluginConfigSchema = {
  title: '子代理编排器',
  fields: {
    maxTurns: { type: 'number', label: '最大工具循环轮数', default: 4 },
    timeoutMs: { type: 'number', label: '子代理总超时 (ms)', default: 45000 },
    allowPrivilegedTools: { type: 'boolean', label: '允许子代理调用特权工具（evolve/ops/config/lifecycle，默认关闭）', default: false },
  },
};

export interface SubAgentConfig {
  id: string; name: string; description: string; prompt: string; model?: ModelSlotValue;
  allowedTools: string[]; triggers: string[]; maxTurns?: number;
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
const isDelegateTool = (t: string) => t.startsWith('delegate_');
/** 特权工具默认 deny-list：子代理沿用父事件身份，若父会话被提示注入，不能借管理员身份动自演进/运维/配置/生命周期 */
const PRIVILEGED_TOOL_RE = /^(?:evolve_plugin|rollback_plugin|ops_|config_|lifecycle_)|_(?:config|lifecycle)$/;
const isPrivilegedTool = (t: string) => PRIVILEGED_TOOL_RE.test(t);

function sendRouteError(res: WebuiResponse | undefined, status: number, error: string): unknown {
  if (res?.writeHead) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end?.(JSON.stringify({ ok: false, error }));
    return undefined;
  }
  return { ok: false, status, error };
}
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
    allowedTools: Array.isArray(item.allowedTools) ? [...new Set(item.allowedTools.map((x) => String(x)).filter((t) => t && !isDelegateTool(t)))] : [],
    triggers: Array.isArray(item.triggers) ? item.triggers.map((x) => String(x).trim()).filter(Boolean).slice(0, 32) : [],
    ...(maxTurns ? { maxTurns } : {}),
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
export function apply(ctx: Context, config: Record<string, unknown> = {}) {
  const defaultMaxTurns = Math.max(1, Math.min(12, Number(config.maxTurns) || 4));
  const privilegedAllowed = config.allowPrivilegedTools === true;
  const timeoutMs = Math.min(120_000, Math.max(1000, Number(config.timeoutMs) || 45_000));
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

  const resolveSubTools = async (agent: SubAgentConfig, event?: UnifiedMessageEvent): Promise<{ schemas: ToolSchema[]; visible: Set<string> }> => {
    const allowed = new Set((agent.allowedTools ?? []).map(String).filter((t) => t && !isDelegateTool(t)));
    let sessionAllowed: Set<string> | undefined;
    if (event) {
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
    const schemas: ToolSchema[] = [], visible = new Set<string>();
    for (const info of ctx.pipeline.listTools()) {
      if (isDelegateTool(info.name) || isDelegateTool(info.spec.name)) continue;
      if (!privilegedAllowed && (isPrivilegedTool(info.name) || isPrivilegedTool(info.spec.name))) continue;
      if (info.policy?.enabled === false) continue;
      if (!allowed.has(info.name) && !allowed.has(info.spec.name)) continue;
      if (
        sessionAllowed &&
        !sessionAllowed.has(info.name) &&
        !sessionAllowed.has(info.spec.name)
      ) continue;
      const effScope = info.policy?.scope ?? info.spec.scope ?? 'all';
      if (event?.chatType && effScope !== 'all' && effScope !== event.chatType) continue;
      const effAdmin = info.policy?.adminOnly ?? info.spec.adminOnly ?? false;
      // fail-closed：没有 event 或 auth 服务不可用时，绝不向子代理暴露 adminOnly 工具。
      if (effAdmin && (!event || !auth?.isAdmin || !auth.isAdmin(event))) continue;
      schemas.push({ name: info.name, description: info.spec.description, parameters: info.spec.parameters });
      visible.add(info.name);
    }
    schemas.sort((a, b) => a.name.localeCompare(b.name));
    return { schemas, visible };
  };

  const runSubAgent = async (agent: SubAgentConfig, taskText: string, event: UnifiedMessageEvent | undefined, signal: AbortSignal | undefined, runId: string) => {
    const maxTurns = Math.max(1, Math.min(12, Number(agent.maxTurns ?? defaultMaxTurns) || defaultMaxTurns));
    const { schemas, visible } = await resolveSubTools(agent, event);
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
    const sessionId = `subagent:${agent.id}:${runId}`;

    for (let turn = 0; turn < maxTurns; turn++) {
      if (signal?.aborted) throw new Error('子代理执行已中止');
      const isLast = turn === maxTurns - 1;
      const turnTools = !isLast && schemas.length > 0 ? schemas : undefined;
      // 跨厂商协议兼容：收尾指令必须是 user，不能把 system 插到对话中段。
      if (isLast && turnsUsed > 0) messages.push({ role: 'user', content: '工具调用轮次已达上限，请直接汇总最终结论，不要再调用工具。' });
      const res = await ctx.llm.chat({
        model: agent.model?.uid ? agent.model : undefined,
        task: codingTask ? 'coding' : 'chat', sessionId,
        systemPrompt: agent.prompt, messages, tools: turnTools, signal,
      });
      turnsUsed++;
      if (signal?.aborted) throw new Error('子代理执行已中止');
      if (res.text?.trim()) finalText = res.text.trim();
      const calls = turnTools && res.toolCalls?.length ? res.toolCalls : [];
      if (!calls.length) { finalText = res.text || finalText; break; }
      messages.push({ role: 'assistant', content: res.text || '', toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })) });
      for (const tc of calls) {
        if (signal?.aborted) throw new Error('子代理执行已中止');
        let out: string, ok = true;
        if (isDelegateTool(tc.name)) { ok = false; out = `拒绝执行 "${tc.name}"：禁止子代理递归调用委派工具。`; }
        else if (!visible.has(tc.name)) { ok = false; out = `拒绝执行 "${tc.name}"：工具未授权或当前会话无权调用。`; }
        else {
          try {
            if (!event) throw new Error('缺少会话上下文，已拒绝执行工具');
            // 走完整权限链并把父 signal 透传下去，/stop 与超时能取消子工具。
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
        toolLog.push({ name: tc.name, ok, output: clipped.slice(0, 200) });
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
          const startedAt = Date.now();
          if (activeRuns.has(runId)) throw new Error('运行 ID 冲突，请重试');
          const controller = linkController(signal);
          activeRuns.set(runId, { controller, kind: 'delegate', agentId: agent.id, startedAt });
          try {
            const result = await runSubAgent(agent, full || '请执行任务', event, controller.signal, runId);
            recordHistory({
              runId, agentId: agent.id, agentName: agent.name, kind: 'delegate', startedAt,
              durationMs: Date.now() - startedAt, turnsUsed: result.turnsUsed, ok: true,
              text: result.text.slice(0, 800), toolLog: result.toolLog,
            });
            // 直接把附件声明回给主回合的 reason-loop：它会与主代理产物合并、去重并统一限额。
            return result.images || result.files
              ? {
                  text: result.text,
                  ...(result.images ? { images: result.images } : {}),
                  ...(result.files ? { files: result.files } : {}),
                }
              : result.text;
          } catch (error) {
            recordHistory({
              runId, agentId: agent.id, agentName: agent.name, kind: 'delegate', startedAt,
              durationMs: Date.now() - startedAt, turnsUsed: 0, ok: false, text: '',
              error: errorText(error), toolLog: [],
            });
            throw error;
          } finally {
            activeRuns.delete(runId);
            releaseController(controller);
          }
        },
      }));
    }
  };

  rebuildTools();
  ctx.effect(() => () => {
    disposeTools();
    for (const ac of activeControllers) {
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
  ctx.webui.registerRoute(name, 'GET', '/agents', () => ({
    agents, maxTurns: defaultMaxTurns, timeoutMs, running: activeRuns.size,
    availableTools: ctx.pipeline.listTools().filter((t) => !isDelegateTool(t.name) && (privilegedAllowed || !isPrivilegedTool(t.name))).map((t) => ({ name: t.name, plugin: t.plugin, description: t.spec.description, scope: t.policy?.scope ?? t.spec.scope ?? 'all', adminOnly: t.policy?.adminOnly ?? t.spec.adminOnly ?? false })),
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
    if (maxTurnsRaw !== undefined && (!Number.isInteger(maxTurnsRaw) || maxTurnsRaw < 1 || maxTurnsRaw > 12)) {
      return sendRouteError(res, 400, 'maxTurns 必须是 1..12 的整数');
    }
    const agent: SubAgentConfig = {
      id, name: String(b.name || id).slice(0, 64), description: String(b.description || b.name || id).slice(0, 200),
      prompt, model: b.model && typeof b.model === 'object' && 'uid' in (b.model as object) ? (b.model as ModelSlotValue) : undefined,
      allowedTools: Array.isArray(b.allowedTools) ? [...new Set<string>(b.allowedTools.map((x: unknown) => String(x)).filter((t: string) => t && !isDelegateTool(t) && (privilegedAllowed || !isPrivilegedTool(t))))] : [],
      triggers: Array.isArray(b.triggers) ? b.triggers.map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 32) : [],
      maxTurns: maxTurnsRaw,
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
    const controller = linkController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout ${timeoutMs}ms`)), timeoutMs);
    activeRuns.set(runId, { controller, kind: 'test', agentId: agent.id, startedAt });
    // 禁止从 body 注入 senderId：否则任意管理员 UID 都能被写进合成事件，直接满足 ctx.auth.isAdmin
    const ev: UnifiedMessageEvent = { platform: 'webui', chatType, sessionId: `subagent-test:${agent.id}:${runId}`, senderId: 'webui-test', senderName: 'WebUI', isAtBot: true, isReplyToBot: false, text: task, synthetic: true, skipMemory: true, reply: async () => {} };
    try {
      const r = await runSubAgent(agent, task, ev, controller.signal, runId);
      recordHistory({
        runId, agentId: agent.id, agentName: agent.name, kind: 'test', startedAt,
        durationMs: Date.now() - startedAt, turnsUsed: r.turnsUsed, ok: true,
        text: r.text.slice(0, 800), toolLog: r.toolLog,
      });
      return { ok: true, runId, result: r.text, turnsUsed: r.turnsUsed, toolLog: r.toolLog, durationMs: Date.now() - startedAt };
    } catch (err) {
      recordHistory({
        runId, agentId: agent.id, agentName: agent.name, kind: 'test', startedAt,
        durationMs: Date.now() - startedAt, turnsUsed: 0, ok: false, text: '', error: errorText(err), toolLog: [],
      });
      return { ok: false, runId, error: errorText(err), durationMs: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
      activeRuns.delete(runId);
      releaseController(controller);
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
