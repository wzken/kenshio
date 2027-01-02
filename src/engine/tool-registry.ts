import type {
  Decision,
  ReplyContent,
  ToolActionResult,
  ToolCompletion,
  ToolExecution,
  ToolInfo,
  ToolPolicy,
  ToolSpec,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { createDeadline, raceWithSignal, timeoutOf } from './timeout.ts';
import { actionIdentity, claimActionCall, currentActionAllowed, isReceiptRead } from './action-receipts.ts';
import { canonicalJson } from './canonical-json.ts';

export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
export const MAX_TOOL_TIMEOUT_MS = 120_000;
export const DEFAULT_TOOL_CLEANUP_GRACE_MS = 1_500;

function failureOutcome(error: unknown, signal?: AbortSignal): ToolCompletion['outcome'] {
  if (error instanceof ToolTimeoutError) return 'timeout';
  if (error instanceof ToolDeniedError) return 'denied';
  return signal?.aborted ? 'cancelled' : 'error';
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

interface ExecutionFacts {
  executed: boolean;
  actionStatus?: ToolActionResult['status'];
}

export interface ToolInterceptionHooks {
  isAdmin?(event: UnifiedMessageEvent): boolean;
  guard?(exec: ToolExecution): { deny: string } | void;
  settled?(completion: ToolCompletion): void;
  scopedResult?(completion: ToolCompletion, facts: ExecutionFacts, event: UnifiedMessageEvent): void;
  beforeWrite?(entry: RegisteredToolEntry, event: UnifiedMessageEvent, intentId?: string): void;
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

async function waitForCleanup(execution: Promise<unknown>, graceMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); });
  try {
    await Promise.race([execution.then(() => {}, () => {}), grace]);
  } finally {
    clearTimeout(timer);
  }
}

export class ToolRegistry {
  private readonly hooks: ToolInterceptionHooks;
  private readonly cleanupGraceMs: number;
  private nextId = 1;
  private readonly entries: RegisteredToolEntry[] = [];
  private readonly policies = new Map<string, ToolPolicy>();
  private readonly policySources = new Map<string, boolean>();

  constructor(hooks: ToolInterceptionHooks = {}, options: ToolRegistryOptions = {}) {
    this.hooks = hooks;
    const requestedGrace = Number(options.cleanupGraceMs ?? DEFAULT_TOOL_CLEANUP_GRACE_MS);
    this.cleanupGraceMs = Number.isFinite(requestedGrace)
      ? Math.min(DEFAULT_TOOL_CLEANUP_GRACE_MS, Math.max(0, Math.floor(requestedGrace)))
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
    const policy = this.policies.get(entry.exposedName) ?? this.policies.get(entry.spec.name);
    return [...this.policySources.values()].includes(false) ? { ...policy, enabled: false } : policy;
  }

  setPolicySourceAvailable(source: string, available: boolean | null): boolean | undefined {
    const previous = this.policySources.get(source);
    if (available === null) this.policySources.delete(source);
    else this.policySources.set(source, available);
    return previous;
  }

  suspendPolicySource(source: string): void {
    if (this.policySources.has(source)) this.policySources.set(source, false);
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
      adminOnly: entry.spec.slashOnly && entry.spec.adminOnly === true
        ? true : policy?.adminOnly ?? entry.spec.adminOnly ?? false,
      triggers: entry.spec.slashOnly ? [] : policy?.triggers ?? entry.spec.triggers ?? [],
      resident: entry.spec.slashOnly ? false : policy?.resident ?? entry.spec.resident ?? false,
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
    for (const entry of this.entries) {
      const view = this.resolveView(entry);
      if (!view.enabled) continue;
      if (view.slashCommand === command || entry.slashConflictAlias === command) {
        return view;
      }
    }
    return undefined;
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
      if (!view.enabled || entry.spec.slashOnly) {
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
      if (allowedSet && !allowedSet.has(entry.exposedName)) {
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
        entry.exposedName === entry.spec.name && view.resident === entry.spec.resident
          ? entry.spec
          : { ...entry.spec, name: entry.exposedName, resident: view.resident };
      selected.push({ name: entry.exposedName, spec: exposedSpec });
    }

    // Deterministic sort preserves LLM prompt KV-Cache prefix
    selected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      tools: selected.map((item) => item.spec),
      droppedTools,
    };
  }

  /** 工具返回或失败后只报告一次终态。 */
  async executeView(
    view: EffectiveToolView,
    args: unknown,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<string | ReplyContent> {
    const startedAt = performance.now();
    let outcome: ToolCompletion['outcome'] = 'error';
    const facts: ExecutionFacts = { executed: false };
    try {
      const result = await this.executeViewCore(view, args, facts, event, signal);
      outcome = result.outcome;
      return result.value;
    } catch (error) {
      outcome = failureOutcome(error, signal);
      throw error;
    } finally {
      const completion = Object.freeze({ toolName: view.entry.exposedName, outcome,
        durationMs: performance.now() - startedAt, finishedAt: Date.now() });
      try {
        if (event?.onToolSettled) this.hooks.scopedResult?.(completion, facts, event);
      } catch { /* A scoped observer must not suppress global statistics. */ }
      try {
        this.hooks.settled?.(completion);
      } catch (error) {
        console.error('[tool-registry] completion listener failed:', error);
      }
    }
  }

  private async executeViewCore(
    view: EffectiveToolView,
    args: unknown,
    facts: ExecutionFacts,
    event?: UnifiedMessageEvent,
    signal?: AbortSignal,
  ): Promise<{ outcome: 'success' | 'denied'; value: string | ReplyContent }> {
    // 预取消必须在任何策略钩子之前短路：既不能跑 pre，也不能启动执行计时器。
    if (signal?.aborted) throw cancellationError();
    const binding = claimActionCall(view.entry, event);
    const identity = event && actionIdentity(event);
    const read = isReceiptRead(view.entry, event);
    const strict = !!view.entry.spec.action || read;
    const approvedArgs = strict ? canonicalJson(args) : undefined;
    const assertAuthorized = (recheckGuard = false): void => {
      if (signal?.aborted) throw cancellationError();
      if (strict && recheckGuard && this.hooks.guard) {
        const { exposedName: toolName, plugin } = view.entry;
        let veto;
        try {
          veto = this.hooks.guard({ toolName, plugin, args, event, signal });
        } catch {
          if (signal?.aborted) throw cancellationError();
          throw new ToolDeniedError(toolName, '工具权限复核失败');
        }
        if (veto) throw new ToolDeniedError(toolName, veto.deny);
      }
      const current = this.resolveView(view.entry);
      if (!this.entries.includes(view.entry) || !current.enabled
        || (event && strict && !currentActionAllowed(event, view.entry.plugin, view.entry.exposedName))
        || (event && actionIdentity(event) !== identity) || (binding && !binding.current())
        || (approvedArgs !== undefined && canonicalJson(args) !== approvedArgs)
        || (current.scope !== 'all' && (current.scope !== view.scope || current.scope !== event?.chatType))
        || (current.adminOnly && (!view.adminOnly || !event || this.hooks.isAdmin?.(event) !== true))) {
        throw new ToolDeniedError(view.entry.exposedName, '工具或其权限在等待期间已变更');
      }
    };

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
    let action: ReturnType<NonNullable<typeof binding>['reserve']>;
    const execPromise = Promise.resolve().then(() => {
      if (deadline.signal.aborted) {
        throw deadline.signal.reason instanceof Error
          ? deadline.signal.reason
          : cancellationError();
      }
      assertAuthorized(true);
      const input = args as Record<string, unknown>;
      if (binding) {
        action = binding.reserve(input);
        if (!action) return '本轮已提交相同操作，未重复执行。请根据已有结果答复或查询当前状态。';
      }
      if (event && view.entry.spec.action) this.hooks.beforeWrite?.(view.entry, event, action?.intentId);
      facts.executed = true;
      if (view.entry.spec.action) facts.actionStatus = 'unknown';
      return view.entry.spec.execute(input, {
        event, signal: deadline.signal,
        ...(action ? { reportAction: action.reportAction } : {}),
        ...(view.entry.spec.action ? { assertAuthorized: () => {
          deadline.signal.throwIfAborted();
          assertAuthorized(true);
        } } : {}),
      });
    });
    let rawResult: string | ReplyContent;
    try {
      rawResult = await raceWithSignal(execPromise, deadline.signal);
    } catch (err) {
      if (!signal?.aborted) action?.publish(true);
      if (!deadline.signal.aborted) {
        if (action && !(err instanceof ToolDeniedError)) throw new Error('操作结果无法确认，请先查询当前状态，不要重复执行。');
        throw err;
      }
      deadline.dispose();
      // 已协作结束的工具立即退出，未结束的工具最多等完宽限。
      await waitForCleanup(execPromise, this.cleanupGraceMs);
      if (timeoutOf(deadline.signal, 'TOOL_EXECUTE')) throw new ToolTimeoutError(view.entry.exposedName, view.timeoutMs);
      throw cancellationError();
    } finally {
      action?.seal();
      deadline.dispose();
    }

    if (signal?.aborted) throw cancellationError();
    if (strict) assertAuthorized();
    if (binding && !action) return { outcome: 'denied', value: rawResult };
    if (this.hooks.post) {
      try {
        const verdict = await raceWithSignal(
          Promise.resolve().then(() => this.hooks.post!(view.entry, args, rawResult, event, signal)),
          signal,
        );
        if (verdict && typeof verdict.block === 'string') {
          if (read) throw new ToolDeniedError(view.entry.exposedName, '核对结果未获准展示');
          return { outcome: 'denied', value: verdict.block };
        }
      } catch (err) {
        if (signal?.aborted) throw cancellationError();
        if (read) throw new ToolDeniedError(view.entry.exposedName, '核对结果未获准展示');
        if (view.entry.spec.action) return { outcome: 'denied', value: '操作结果未通过后置校验，未展示。请勿重复执行。' };
        console.error('[tool-registry] post-execute hook error (按原结果处理):', err);
      }
    }
    if (signal?.aborted) throw cancellationError();
    if (strict) assertAuthorized(read);
    if (action) facts.actionStatus = action.publish() ?? 'unknown';
    return { outcome: 'success', value: rawResult ?? '' };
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
