// Native host lifecycle. A module owns its registrations; packages are distribution units,
// not a second set of event buses or independent message consumers.
export const PluginState = {
  pending: 'pending', loading: 'loading', active: 'active', failed: 'failed',
  stopping: 'stopping', disposed: 'disposed',
} as const;
type State = typeof PluginState[keyof typeof PluginState];
type Cleanup = () => unknown;
type Dependencies = readonly string[] | Record<string, unknown>;
export interface Plugin {
  name?: string;
  inject?: Dependencies;
  apply(ctx: Context, config: never): unknown;
}
type Startup = (ctx: Context, config: never) => unknown;
type ServiceClass = new (ctx: Context, config: never) => Service;
type Definition = Plugin | Startup | ServiceClass;
type ConfigFor<P extends Definition> = P extends ServiceClass ? ConstructorParameters<P>[1] : P extends Startup ? Parameters<P>[1] : P extends Plugin ? Parameters<P['apply']>[1] : never;
type ConfigInput<P extends Definition> = [ConfigFor<P>] extends [never | undefined] ? unknown : ConfigFor<P>;
interface Runtime {
  definition: Definition;
  callback: Startup;
  name?: string;
  required: readonly string[];
  fibers: Set<PluginScope>;
}
export interface Events {
  'internal/plugin'(instance: PluginScope): void;
}
type Handler = (...args: unknown[]) => unknown;
type Key = keyof Events;

class EventBus {
  private readonly handlers = new Map<Key, Set<Handler>>();
  subscribe(name: Key, handler: Handler) {
    const listeners = this.handlers.get(name) ?? new Set<Handler>();
    this.handlers.set(name, listeners);
    // Each registration owns its own unsubscribe, even for shared callbacks.
    const entry: Handler = (...args) => handler(...args);
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
      if (!listeners.size) this.handlers.delete(name);
    };
  }
  // The caller controls scheduling, timeouts and whether a decision is mandatory.
  dispatch<K extends Key>(mode: 'serial' | 'parallel', args: [K, ...unknown[]]): Array<(...args: unknown[]) => ReturnType<Events[K]>>;
  dispatch(mode: 'serial' | 'parallel', args: [string | symbol, ...unknown[]]): Handler[];
  dispatch(_mode: 'serial' | 'parallel', [name]: [string | symbol, ...unknown[]]): Handler[] {
    return [...this.handlers.get(name as Key) ?? []];
  }
  async serial<K extends Key>(name: K, ...args: Parameters<Events[K]>) {
    for (const handler of this.dispatch('serial', [name])) {
      const result = await handler(...args);
      if (result !== undefined) return result;
    }
  }
}

class Diagnostics {
  private readonly sinks = new Set<(message: { type: 'error'; args: unknown[] }) => void>();
  exporter(sink: { export(message: { type: 'error'; args: unknown[] }): void }) {
    this.sinks.add(sink.export);
    return () => { this.sinks.delete(sink.export); };
  }
  error(reason: unknown) {
    if (!this.sinks.size) console.error('[host]', reason);
    for (const sink of this.sinks) {
      try { sink({ type: 'error', args: [reason] }); } catch { /* observers do not own the operation */ }
    }
  }
}

interface Provision { name: string; owner: PluginScope; value: unknown }
class Host {
  readonly services = new Map<string, Provision>();
  readonly registry = new Map<Definition, Runtime>();
  readonly events = new EventBus();
  readonly logger = new Diagnostics();
  nextId = 1;

  *instances() {
    for (const runtime of this.registry.values()) yield* runtime.fibers;
  }
  wake() {
    for (const instance of [...this.instances()]) {
      if (instance.state === PluginState.pending && instance.ready()) {
        void instance.start().catch((err: unknown) => this.logger.error(err));
      }
    }
  }
}

function requirements(inject?: Dependencies): string[] {
  if (!inject) return [];
  if (Array.isArray(inject)) return [...inject];
  if ('required' in inject || 'optional' in inject) {
    if (!('required' in inject)) return [];
    if (!Array.isArray(inject.required)) throw new TypeError('required services must be a list');
    return [...inject.required];
  }
  return Object.entries(inject).filter(([, spec]) => spec !== false && !(spec && typeof spec === 'object' && 'required' in spec && spec.required === false)).map(([name]) => name);
}

export class PluginScope {
  readonly parent: Context;
  readonly ctx: Context;
  readonly runtime?: Runtime;
  readonly name: string;
  readonly provisions = new Set<Provision>();
  readonly children = new Set<PluginScope>();
  readonly uid: number;
  state: State;
  private readonly config: unknown;
  private readonly cleanups = new Set<Cleanup>();
  private starting?: Promise<PluginScope>;
  private stopping?: Promise<void>;
  private retired = false;
  private cleanupFailure?: Error;

  constructor(ctx: Context, parent?: Context, runtime?: Runtime, config?: unknown) {
    this.ctx = ctx;
    this.parent = parent ?? ctx;
    this.runtime = runtime;
    this.config = config;
    this.name = runtime?.name || parent?.fiber.name || 'root';
    this.state = parent ? PluginState.pending : PluginState.active;
    this.uid = ctx.host.nextId++;
    parent?.fiber.children.add(this);
    runtime?.fibers.add(this);
  }
  assertActive() {
    if (this.retired || (this.state !== PluginState.active && this.state !== PluginState.loading)) {
      throw new Error(`Plugin ${this.name} is not active (${this.state})`);
    }
  }
  ready() {
    const parent = this.parent.fiber.state;
    return !this.retired && (parent === PluginState.loading || parent === PluginState.active)
      && this.runtime?.required.every(key => this.ctx.host.services.get(key)?.owner.state === PluginState.active);
  }
  start(): Promise<PluginScope> {
    if (this.starting) return this.starting;
    if (!this.runtime || this.state !== PluginState.pending || !this.ready()) return Promise.resolve(this);
    this.state = PluginState.loading;
    const gate = Promise.withResolvers<PluginScope>();
    this.starting = gate.promise;
    void this.activate(this.runtime).then(gate.resolve, gate.reject).finally(() => { this.starting = undefined; });
    return gate.promise;
  }
  private async activate(runtime: Runtime): Promise<PluginScope> {
    try {
      const result = runtime.callback(this.ctx, this.config as never);
      const cleanup = result && typeof result === 'object' && 'then' in result ? await result : result;
      if (typeof cleanup === 'function') this.cleanups.add(cleanup as Cleanup);
      if (this.state === PluginState.loading) {
        this.state = PluginState.active;
        this.ctx.host.wake();
      }
      return this;
    } catch (error) {
      if (this.state === PluginState.loading) {
        this.state = PluginState.failed;
        await this.release();
      }
      throw error;
    }
  }
  track(cleanup: Cleanup) {
    const off = () => {
      if (this.cleanups.delete(off)) return cleanup();
    };
    this.cleanups.add(off);
    return off;
  }
  private async release() {
    const host = this.ctx.host;
    const attempt = async (fn: Cleanup) => {
      try { await fn(); } catch (cause) {
        this.cleanupFailure ??= cause instanceof Error ? cause : new Error(String(cause));
        host.logger.error(cause);
      }
    };
    for (const child of [...this.children].reverse()) await attempt(() => child.dispose());
    if (this.provisions.size) {
      const keys = new Set([...this.provisions].map(p => p.name));
      for (const consumer of [...host.instances()].reverse()) {
        if (consumer !== this && (consumer.state === PluginState.active || consumer.state === PluginState.loading)
          && consumer.runtime?.required.some(key => keys.has(key))) await attempt(() => consumer.stop(false));
      }
    }
    // Run synchronous disposers without a microtask gap. In particular, aborting
    // a request and marking the owning queue closed must happen in the same turn.
    for (const cleanup of [...this.cleanups].reverse()) {
      try {
        const result = cleanup();
        if (result instanceof Promise) await result;
      } catch (cause) {
        this.cleanupFailure ??= cause instanceof Error ? cause : new Error(String(cause));
        host.logger.error(cause);
      }
    }
    this.cleanups.clear();
    for (const entry of this.provisions) {
      if (host.services.get(entry.name) === entry) host.services.delete(entry.name);
    }
    this.provisions.clear();
  }
  stop(retire: boolean): Promise<void> {
    if (retire) this.retired = true;
    if (this.stopping) return this.stopping;
    if (this.state === PluginState.disposed) return Promise.resolve();
    this.state = PluginState.stopping;
    this.stopping = Promise.resolve().then(async () => {
      await this.starting?.catch(() => {});
      await this.release();
      if (this.retired) {
        this.state = PluginState.disposed;
        this.parent.fiber.children.delete(this);
        if (this.runtime) {
          this.runtime.fibers.delete(this);
          if (!this.runtime.fibers.size) this.ctx.registry.delete(this.runtime.definition);
        }
      } else {
        this.state = this.cleanupFailure ? PluginState.failed : PluginState.pending;
      }
      this.stopping = undefined;
      if (this.cleanupFailure) throw this.cleanupFailure;
    });
    return this.stopping;
  }
  dispose(): Promise<void> { return this.stop(true); }
}

/** Only Service subclasses need caller-scoped registration. Plain service values retain identity. */
export abstract class Service {
  protected readonly ctx: Context;
  readonly name: string;
  constructor(ctx: Context, name: string) {
    this.ctx = ctx;
    this.name = name;
    ctx.provide(name, this);
  }
}

export class Context {
  readonly host: Host;
  readonly root: Context;
  readonly fiber: PluginScope;
  private readonly bindings = new WeakMap<Service, Service>();
  constructor(parent?: Context, runtime?: Runtime, config?: unknown) {
    this.host = parent?.host ?? new Host();
    const scope = new Proxy(this, {
      get(target, name, receiver) {
        if (typeof name === 'string' && !Reflect.has(target, name)) return receiver.get(name);
        return Reflect.get(target, name, receiver);
      },
    });
    this.root = parent?.root ?? scope;
    this.fiber = new PluginScope(scope, parent, runtime, config);
    return scope;
  }
  get registry() { return this.host.registry; }
  get events() { return this.host.events; }
  get logger() { return this.host.logger; }
  get<K extends string>(key: K): (K extends keyof Context ? Context[K] : unknown) | undefined;
  get(key: string): unknown {
    const entry = this.host.services.get(key);
    if (!entry) return;
    // An asynchronous factory may have registered a service and still fail.
    // Do not leak its partial instance via optional lookups while it starts.
    if (entry.owner.state === PluginState.loading && entry.owner !== this.fiber) {
      let scope = this.fiber;
      while (scope !== entry.owner && scope !== scope.parent.fiber) scope = scope.parent.fiber;
      if (scope !== entry.owner) return;
    }
    const value = entry.value;
    if (!(value instanceof Service)) return value;
    let scoped = this.bindings.get(value);
    if (!scoped) {
      scoped = new Proxy(value, {
        get: (target, property, receiver) => property === 'ctx' ? this : Reflect.get(target, property, receiver),
      });
      this.bindings.set(value, scoped);
    }
    return scoped;
  }
  provide<K extends keyof Context>(key: K, value: NoInfer<Context[K]>): () => Promise<void>;
  provide(key: string, value: unknown): () => Promise<void>;
  provide(key: string, value: unknown) {
    this.fiber.assertActive();
    if (!key || key === 'then' || key in this || this.host.services.has(key) || value == null) {
      throw new Error(`Invalid or duplicate service: ${key}`);
    }
    const entry = { name: key, owner: this.fiber, value };
    this.fiber.provisions.add(entry);
    this.host.services.set(key, entry);
    if (this.fiber.state === PluginState.active) queueMicrotask(() => this.host.wake());
    return async () => {
      if (this.host.services.get(key) !== entry) return;
      this.host.services.delete(key);
      this.fiber.provisions.delete(entry);
      for (const consumer of [...this.host.instances()].reverse()) {
        if (consumer.runtime?.required.includes(key)) await consumer.stop(false);
      }
      this.host.wake();
    };
  }
  plugin<P extends Definition>(plugin: P, config?: ConfigInput<NoInfer<P>>): PluginScope & PromiseLike<PluginScope>;
  plugin(plugin: Definition, config: unknown = {}): PluginScope & PromiseLike<PluginScope> {
    this.fiber.assertActive();
    let runtime = this.registry.get(plugin);
    if (!runtime) {
      const isClass = typeof plugin === 'function' && plugin.prototype instanceof Service;
      const callback: Startup = isClass
        ? (ctx, options) => new (plugin as ServiceClass)(ctx, options)
        : typeof plugin === 'function' ? plugin as Startup : plugin.apply;
      runtime = { definition: plugin, name: plugin.name, callback,
        required: 'inject' in plugin ? requirements(plugin.inject) : [], fibers: new Set() };
      this.registry.set(plugin, runtime);
    }
    const child = new Context(this, runtime, config).fiber;
    this.emit('internal/plugin', child);
    const task = child.start();
    // The awaitable mounting handle resolves to the plain instance. It can also be
    // disposed before setup completes, without resolving a promise to itself.
    return new Proxy(child, {
      get(target, key) {
        if (key === 'then') return task.then.bind(task);
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PluginScope & PromiseLike<PluginScope>;
  }
  inject(required: string[], setup: (ctx: Context) => unknown) {
    const child = this.plugin({ inject: required, apply: setup });
    void child.then(undefined, (cause: unknown) => this.logger.error(cause));
    return child;
  }
  effect(setup: () => Cleanup | Iterable<Cleanup>) {
    this.fiber.assertActive();
    const result = setup();
    if (typeof result === 'function') return this.fiber.track(result);
    const steps = Array.from(result).reverse();
    return this.fiber.track(async () => { for (const fn of steps) await fn(); });
  }
  on<K extends Key>(name: K, listener: Events[K]) {
    this.fiber.assertActive();
    return this.fiber.track(this.events.subscribe(name, listener as Handler));
  }
  once<K extends Key>(name: K, listener: Events[K]) {
    const off = this.on(name, ((...args: unknown[]) => {
      off();
      return (listener as Handler)(...args);
    }) as Events[K]);
    return off;
  }
  async parallel<K extends Key>(name: K, ...args: Parameters<Events[K]>) {
    await Promise.all(this.events.dispatch('parallel', [name]).map(handler => handler(...args)));
  }
  emit<K extends Key>(name: K, ...args: Parameters<Events[K]>) {
    for (const callback of this.events.dispatch('parallel', [name])) {
      const result = callback(...args);
      if (result instanceof Promise) void result.catch((err: unknown) => this.logger.error(err));
    }
  }
  bail<K extends Key>(name: K, ...args: Parameters<Events[K]>): ReturnType<Events[K]> | undefined {
    for (const callback of this.events.dispatch('serial', [name])) {
      const result = callback(...args);
      if (result !== undefined) return result as ReturnType<Events[K]>;
    }
  }
}
