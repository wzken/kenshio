export interface Adapter { id: string; network: string }
export interface FleetBot { id: string; platform: 'onebot' | 'telegram'; name: string; state: string }
export interface Destination extends Adapter { label: string }
const status: Record<string, string> = {
  connected: '在线', polling: '轮询在线', connecting: '连接中', listening: '等待连接', retrying: '重连中',
  disabled: '停用', unavailable: '未连接', stopped: '已停止', error: '异常',
};

export function destinations(adapters: Adapter[], fleet: FleetBot[]): Destination[] {
  const items = new Map<string, Destination>();
  for (const { id, network } of adapters) items.set(id, { id, network, label: `${id} · 已注册` });
  for (const bot of fleet) {
    const suffix = bot.id === 'default' ? '' : `-${bot.id}`;
    const id = bot.platform + suffix;
    const network = items.get(id)?.network ?? (bot.platform === 'onebot' ? 'qq' : 'telegram') + suffix;
    items.set(id, { id, network, label: `${bot.name} · ${id} · ${status[bot.state] ?? '状态未知'}` });
  }
  return [...items.values()];
}

export function targetForScope(scopeKey: string, bots: Destination[], selected: string) {
  const match = /^([\w-]+):((group|private):[\w.:@-]+)$/.exec(scopeKey);
  if (!match) return;
  const [, network, short] = match;
  if (!network || !short) return;
  const candidates = bots.filter(bot => bot.network === network);
  const builtin = network === 'web' ? 'webchat' : /^(qq|telegram)(-[a-z][a-z0-9_]{0,23})?$/.test(network)
    ? network.replace(/^qq/, 'onebot') : undefined;
  const platform = candidates.find(bot => bot.id === selected)?.id
    ?? (candidates.length > 1 ? undefined : candidates[0]?.id ?? builtin);
  if (!platform) return;
  return { platform, sessionId: platform === 'onebot' || platform === 'webchat' ? short : scopeKey };
}
