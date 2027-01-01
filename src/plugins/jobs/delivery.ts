import type { AdapterInfo, Context } from '../../contracts.ts';

/** 每次挂载独有，断线重连复用；协议适配器卸载时立即失效。 */
export interface DeliveryGate {
  readonly ready: boolean;
  readonly accountId?: string;
  readonly signal: AbortSignal;
}

declare module '../../host/context.ts' {
  interface Events {
    'platform/delivery-gate'(adapterId: string): DeliveryGate | undefined;
    'platform/delivery-ready'(adapterId: string): void;
  }
}

/** 账号只在创建任务时取证，不能等到回执失败后才从接替实例补填。 */
export interface DeliveryBinding {
  adapter: AdapterInfo;
  gate?: DeliveryGate;
  accountId?: string;
}

export function bindDelivery(ctx: Context, adapterId: string | undefined, address: string): DeliveryBinding | undefined {
  try {
    const network = /^(?:group|private):/.test(address) ? 'qq' : address.split(':')[0];
    const adapter = ctx.platform.listAdapters().find(a => adapterId ? a.id === adapterId : a.network === network);
    if (!adapter) return;
    const gate = ctx.bail('platform/delivery-gate', adapter.id);
    const accountId = gate ? gate.accountId : adapter.selfId;
    if (gate?.signal.aborted || (gate && !accountId) || accountId === 'unknown' || (adapter.selfId && accountId !== adapter.selfId)
      || (accountId !== undefined && (!accountId.trim() || accountId !== accountId.trim()))) return;
    return { adapter, gate, accountId };
  } catch { return; }
}

export function sameRecipient(ctx: Context, original: DeliveryBinding): boolean {
  const current = bindDelivery(ctx, original.adapter.id, original.adapter.network);
  if (!current || current.gate !== original.gate || current.adapter.network !== original.adapter.network
    || current.accountId !== original.accountId || current.adapter.selfId !== original.adapter.selfId) return false;
  // 无账号的旧适配器只兼容同次注册的首发。PlatformManager 每次注册都会新建能力对象。
  return Boolean(original.accountId) || current.adapter.capabilities === original.adapter.capabilities;
}

/** 只等待可用性，不执行投递。旧适配器没有协议门槛时，短暂退避后核对原注册。 */
export function waitForDelivery(ctx: Context, adapterId: string, gate: DeliveryGate | undefined, signal: AbortSignal, deadline: number) {
  return new Promise<boolean>(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => finish(false);
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      off();
      signal.removeEventListener('abort', stop);
      resolve(ready);
    };
    const check = () => {
      clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (signal.aborted || remaining <= 0) return stop();
      if (gate?.ready || (!gate && ctx.get('platform')?.listAdapters().some(a => a.id === adapterId))) return finish(true);
      timer = setTimeout(gate ? stop : check, gate ? remaining : Math.min(1000, remaining));
      timer.unref?.();
    };
    const off = ctx.on('platform/delivery-ready', id => { if (id === adapterId) check(); });
    signal.addEventListener('abort', stop, { once: true });
    if (gate || signal.aborted) check();
    else {
      timer = setTimeout(check, Math.min(300, Math.max(0, deadline - Date.now())));
      timer.unref?.();
    }
  });
}
