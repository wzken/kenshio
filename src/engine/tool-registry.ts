import type {
  Decision,
  ReplyContent,
  ToolInfo,
  ToolPolicy,
  ToolSpec,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';

export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;
export const DEFAULT_TOOL_CLEANUP_GRACE_MS = 1_500;

/** 工具失败的归因结果（原自演进信号模块内联保留，供日志/诊断复用）。 */
export type ToolOutcome = 'success' | 'error' | 'timeout' | 'denied';

function normalizeErrorClass(raw: unknown): string {
  const name =
    raw instanceof Error ? raw.name : typeof raw === 'string' ? raw.trim().slice(0, 64) : '';
  if (name === 'ToolTimeoutError' || name === 'ToolDeniedError' || name === 'AbortError') return name;
  return 'Error';
}

/** 由抛错对象得到 outcome/errorClass/message（调用方取消单独归一为 AbortError）。 */
export function describeToolFailure(
  err: unknown,
  options: { cancelled?: boolean } = {},
): { outcome: ToolOutcome; errorClass: string; message: string } {
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'ToolTimeoutError') return { outcome: 'timeout', errorClass: 'ToolTimeoutError', message };
  if (name === 'ToolDeniedError') return { outcome: 'denied', errorClass: 'ToolDeniedError', message };
  if (options.cancelled) {
    return { outcome: 'error', errorClass: 'AbortError', message: message || '工具执行已取消' };
  }
  return { outcome: 'error', errorClass: normalizeErrorClass(name), message };
}

export interface RegisteredToolEntry {
  readonly id: number;
  readonly plugin: string;
  readonly spec: ToolSpec;
  readonly exposedName: string;
  readonly conflictAlias?: string;
  readonly defaultSlash?: string;
  readonly slashConflictAlias?: string;
}

export interface EffectiveToolView {
  readonly entry: RegisteredToolEntry;
  readonly enabled: boolean;
  readonly scope: 'all' | 'group' | 'private';
  readonly adminOnly: boolean;
  readonly triggers: string[];
  readonly resident: boolean;
  readonly timeoutMs: number;
  readonly slashCommand?: string;
}

/** 被 `tools/pre-execute` 策略链拒绝时抛出；消息会作为工具结果回填给模型。 */
export class ToolDeniedError extends Error {
  readonly toolName: string;

  constructor(toolName: string, reason: string) {
    super(reason);
    this.name = 'ToolDeniedError';
    this.toolName = toolName;
  }
}

export interface ToolInterceptionHooks {
  /** 返回 deny 时工具不执行；返回 undefined/allow 继续。抛错/超时一律 fail-closed。 */
  pre?(
    entry: RegisteredToolEntry,
    args: unknown,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<{ deny?: string } | void>;
  /** 可返回纠错反馈替换结果。 */
  post?(
    entry: RegisteredToolEntry,
    args: unknown,
    result: string | ReplyContent | null | undefined,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<{ block?: string } | void>;
}

export interface ToolRegistryOptions {
  /** 中止执行后等待工具协作清理的上限；0 仍让出一个事件循环。 */
  cleanupGraceMs?: number;
}

export class ToolTimeoutError extends Error {
  readonly toolName: string;
  readonly timeoutMs: number;

  constructor(toolName: string, timeoutMs: number) {
    super(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
    this.name = 'ToolTimeoutError';
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

function sanitizeNamespace(plugin: string): string {
  const cleaned = plugin.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
  return cleaned || 'plugin';
}

function normalizeSlash(cmd?: string): string | undefined {
  if (!cmd) return undefined;
  const trimmed = cmd.trim().replace(/^\/+/, '');
  return trimmed || undefined;
}

function cancellationError(): Error {
  const error = new Error('工具执行已取消');
  error.name = 'AbortError';
  return error;
}

function waitForCleanup(graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, graceMs));
  });
}

export class ToolRegistry {
  private readonly hooks: ToolInterceptionHooks;
  private readonly cleanupGraceMs: number;
  private nextId = 1;
  private readonly entries: RegisteredToolEntry[] = [];
  private readonly policies = new Map<string, ToolPolicy>();

  constructor(hooks: ToolInterceptionHooks = {}, options: ToolRegistryOptions = {}) {
    this.hooks = hooks;
    const requestedGrace = Number(options.cleanupGraceMs ?? DEFAULT_TOOL_CLEANUP_GRACE_MS);
    this.cleanupGraceMs = Number.isFinite(requestedGrace)
      ? Math.max(0, Math.floor(requestedGrace))
      : DEFAULT_TOOL_CLEANUP_GRACE_MS;
  }

  register(plugin: string, spec: ToolSpec): { entry: RegisteredToolEntry; dispose: () => void } {
    const id = this.nextId++;
    const ns = sanitizeNamespace(plugin);

    // Tool name conflict resolution: first registrant owns short name, subsequent get `${plugin}__${name}`
    const nameTaken = this.entries.some((e) => e.exposedName === spec.name);
    let exposedName = spec.name;
    let conflictAlias: string | undefined;
    if (nameTaken) {
      let candidate = `${ns}__${spec.name}`;
      let suffix = 2;
      while (this.entries.some((e) => e.exposedName === candidate)) {
        candidate = `${ns}__${spec.name}_${suffix++}`;
      }
      exposedName = candidate;
      conflictAlias = candidate;
    }

    // Slash command conflict resolution: first registrant owns `/cmd`, subsequent get `/plugin.cmd`
    const rawSlash = normalizeSlash(spec.slashCommand);
    let defaultSlash = rawSlash;
    let slashConflictAlias: string | undefined;
    if (rawSlash) {
      const slashTaken = this.entries.some(
        (e) => e.defaultSlash === rawSlash || e.slashConflictAlias === rawSlash,
      );
      if (slashTaken) {
        let candidate = `${ns}.${rawSlash}`;
        let suffix = 2;
        while (
          this.entries.some(
            (e) => e.defaultSlash === candidate || e.slashConflictAlias === candidate,
          )
        ) {
          candidate = `${ns}.${rawSlash}_${suffix++}`;
        }
        defaultSlash = candidate;
        slashConflictAlias = candidate;
        conflictAlias ??= candidate;
      }
    }

    const entry: RegisteredToolEntry = {
      id,
      plugin,
      spec,
      exposedName,
      conflictAlias,
      defaultSlash,
      slashConflictAlias,
    };
    this.entries.push(entry);

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      const idx = this.entries.findIndex((item) => item.id === id);
      if (idx >= 0) {
        this.entries.splice(idx, 1);
      }
    };

    return { entry, dispose };
  }

  setPolicy(name: string, policy: ToolPolicy | null): void {
    if (policy === null) {
      this.policies.delete(name);
    } else {
      this.policies.set(name, { ...policy });
    }
  }

  private getPolicy(entry: RegisteredToolEntry): ToolPolicy | undefined {
    return this.policies.get(entry.exposedName) ?? this.policies.get(entry.spec.name);
  }

  resolveView(entry: RegisteredToolEntry): EffectiveToolView {
    const policy = this.getPolicy(entry);
    const rawTimeout = policy?.timeoutMs ?? entry.spec.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const timeoutMs = Math.min(Math.max(1, Math.floor(rawTimeout)), MAX_TOOL_TIMEOUT_MS);
    const slashAlias = normalizeSlash(policy?.slashAlias);
    return {
      entry,
      enabled: policy?.enabled ?? true,
      scope: policy?.scope ?? entry.spec.scope ?? 'all',
      adminOnly: policy?.adminOnly ?? entry.spec.adminOnly ?? false,
      triggers: policy?.triggers ?? entry.spec.triggers ?? [],
      resident: policy?.resident ?? entry.spec.resident ?? false,
      timeoutMs,
      slashCommand: slashAlias ?? entry.defaultSlash,
    };
  }

  listTools(): ToolInfo[] {
    return this.entries.map((entry) => ({
      name: entry.exposedName,
      plugin: entry.plugin,
      spec: entry.slashConflictAlias
        ? { ...entry.spec, slashCommand: entry.defaultSlash }
        : entry.spec,
      policy: this.getPolicy(entry),
      conflictAlias: entry.conflictAlias,
    }));
  }

  findByName(name: string): EffectiveToolView | undefined {
    const exact = this.entries.find((e) => e.exposedName === name);
    if (exact) return this.resolveView(exact);
    const byAlias = this.entries.find((e) => e.conflictAlias === name);
    if (byAlias) return this.resolveView(byAlias);
    const byOrig = this.entries.find((e) => e.spec.name === name);
    return byOrig ? this.resolveView(byOrig) : undefined;
  }

  findBySlash(command: string): EffectiveToolView | undefined {
    const norm = normalizeSlash(command);
    if (!norm) return undefined;
    for (const entry of this.entries) {
      const view = this.resolveView(entry);
      if (!view.enabled) continue;
      if (view.slashCommand === norm || entry.slashConflictAlias === norm) {
        return view;
      }
    }
    return undefined;
  }

  hasRegisteredSlash(command: string): boolean {
    return this.findBySlash(command) !== undefined;
  }

  selectForRequest(
    event: UnifiedMessageEvent,
    decision: Decision,
    isAdmin: boolean,
  ): { tools: ToolSpec[]; droppedTools: number } {
    const allowedSet =
      Array.isArray(decision.allowedTools) ? new Set(decision.allowedTools) : undefined;
    const corpus = `${event.text}\n${event.quoted?.text ?? ''}`.toLowerCase();

    const selected: { name: string; spec: ToolSpec }[] = [];
    let droppedTools = 0;

    for (const entry of this.entries) {
      const view = this.resolveView(entry);
      if (!view.enabled) {
        droppedTools++;
        continue;
      }
      if (view.scope !== 'all' && view.scope !== event.chatType) {
        droppedTools++;
        continue;
      }
      // resident + adminOnly（如 memory_supersede）必须保持同 scope 声明稳定，
      // 否则管理员/群友交替发言会让 tools schema 乒乓变化、击穿前缀缓存。
      // 权限拦截留在执行期 pipeline.runTool 的 fail-closed 链里。
      if (view.adminOnly && !view.resident && !isAdmin) {
        droppedTools++;
        continue;
      }
      if (
        allowedSet &&
        !allowedSet.has(entry.exposedName) &&
        !allowedSet.has(entry.spec.name)
      ) {
        droppedTools++;
        continue;
      }

      const matchedTrigger =
        view.resident ||
        (view.triggers.length > 0 &&
          view.triggers.some((t) => {
            const kw = t.trim().toLowerCase();
            return kw.length > 0 && corpus.includes(kw);
          }));

      if (!matchedTrigger) {
        droppedTools++;
        continue;
      }

      const exposedSpec: ToolSpec =
        entry.exposedName === entry.spec.name
          ? entry.spec
          : { ...entry.spec, name: entry.exposedName };
      selected.push({ name: entry.exposedName, spec: exposedSpec });
    }

    // Deterministic sort preserves LLM prompt KV-Cache prefix
    selected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      tools: selected.map((item) => item.spec),
      droppedTools,
    };
  }

  /**
   * 执行工具（超时/取消/hook 语义见 `executeViewCore()`）。
   *
   * 自 v2.1.13 起自演进信号采集已下线；保留此薄封装以维持既有调用面。
   */
  async executeView(
    view: EffectiveToolView,
    args: unknown,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent> {
    return this.executeViewCore(view, args, event, signal);
  }

  private async executeViewCore(
    view: EffectiveToolView,
    args: unknown,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent> {
    // 预取消必须在任何策略钩子之前短路：既不能跑 pre，也不能启动执行计时器。
    if (signal?.aborted) throw cancellationError();

    // 前置策略链与人工审批都在工具执行计时器之外。任何异常/超时都 fail-closed。
    if (this.hooks.pre) {
      let verdict: { deny?: string } | void;
      try {
        const pending = Promise.resolve().then(() => {
          if (signal?.aborted) throw cancellationError();
          return this.hooks.pre!(view.entry, args, event, signal);
        });
        verdict = await raceWithSignal(pending, signal);
      } catch (err) {
        if (signal?.aborted) throw cancellationError();
        const detail = err instanceof Error ? err.message : String(err);
        throw new ToolDeniedError(
          view.entry.exposedName,
          `工具前置校验失败：${detail || 'unknown error'}`,
        );
      }
      if (verdict && typeof verdict === 'object' && typeof verdict.deny === 'string') {
        throw new ToolDeniedError(view.entry.exposedName, verdict.deny);
      }
    }
    if (signal?.aborted) throw cancellationError();

    // 只有 execute 本体消耗工具执行超时；pre/审批/清理/post 均不计入。
    const deadline = createDeadline(signal, view.timeoutMs, 'TOOL_EXECUTE');

    let rawResult: string | ReplyContent | null | undefined;
    try {
      const execPromise = Promise.resolve().then(() => {
        if (deadline.signal.aborted) {
          throw deadline.signal.reason instanceof Error
            ? deadline.signal.reason
            : cancellationError();
        }
        return (view.entry.spec.execute as (
          a: Record<string, unknown>,
          o: { event?: typeof event; signal: AbortSignal },
        ) => unknown)(args as Record<string, unknown>, { event, signal: deadline.signal });
      }) as Promise<string | ReplyContent | null | undefined>;
      rawResult = await raceWithSignal(execPromise, deadline.signal);
    } catch (err) {
      if (!deadline.signal.aborted) throw err;
      deadline.dispose();
      // 超时/取消先让工具看到 abort，再给协作清理一个宽限；0ms 也至少让出一个事件循环。
      await waitForCleanup(this.cleanupGraceMs);
      if (timeoutOf(deadline.signal, 'TOOL_EXECUTE')) throw new ToolTimeoutError(view.entry.exposedName, view.timeoutMs);
      throw cancellationError();
    } finally {
      deadline.dispose();
    }

    if (signal?.aborted) throw cancellationError();
    if (this.hooks.post) {
      try {
        const verdict = await raceWithSignal(
          Promise.resolve().then(() => this.hooks.post!(view.entry, args, rawResult, event, signal)),
          signal,
        );
        if (
          verdict &&
          typeof verdict === 'object' &&
          typeof (verdict as { block?: unknown }).block === 'string'
        ) {
          return String((verdict as { block: string }).block);
        }
      } catch (err) {
        if (signal?.aborted) throw cancellationError();
        console.error('[tool-registry] post-execute hook error (按原结果处理):', err);
      }
    }
    if (signal?.aborted) throw cancellationError();
    return rawResult ?? '';
  }
}

export function bindSlashArgs(spec: ToolSpec, rawArgs: string): Record<string, unknown> {
  const props = spec.parameters?.properties;
  if (props && typeof props === 'object') {
    const keys = Object.keys(props as Record<string, unknown>);
    if (keys.length > 0) {
      return { [keys[0]]: rawArgs, _raw: rawArgs };
    }
  }
  return { input: rawArgs, _raw: rawArgs };
}
