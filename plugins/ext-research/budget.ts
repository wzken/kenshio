import type { StorageService } from '../../src/contracts.ts';

/**
 * 搜索服务计价、用量统计与预算/熔断。
 *
 * 口径：`costOf()` 一律返回人民币（元）。Tavily 官方按美元计价，内置单价即美元，
 * 折算时乘 `exchangeRate`；价格覆盖值按「每千次 CNY」理解。
 */
export const SERVICE_IDS = ['deepseek', 'tavily', 'searxng', 'bing', 'duckduckgo'] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

export const SERVICE_LABELS: Record<ServiceId, string> = {
  deepseek: 'DeepSeek',
  tavily: 'Tavily',
  searxng: 'SearXNG',
  bing: 'Bing',
  duckduckgo: 'DuckDuckGo',
};

const BUILTIN_PRICES: Record<ServiceId, { amount: number; currency: 'CNY' | 'USD' }> = {
  deepseek: { amount: 5, currency: 'CNY' },
  tavily: { amount: 8, currency: 'USD' },
  searxng: { amount: 0, currency: 'CNY' },
  bing: { amount: 0, currency: 'CNY' },
  duckduckgo: { amount: 0, currency: 'CNY' },
};

export const DEFAULT_EXCHANGE_RATE = 7.2;
export type PriceOverrides = Partial<Record<ServiceId, number>>;
export type ServiceCaps = Partial<Record<ServiceId, number>>;

export interface PriceOptions {
  exchangeRate: number;
  overrides: PriceOverrides;
}

export function isServiceId(value: unknown): value is ServiceId {
  return typeof value === 'string' && (SERVICE_IDS as readonly string[]).includes(value);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function exchangeRateOf(raw: unknown): number {
  const rate = Number(raw);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_EXCHANGE_RATE;
}

function parseLines(raw: unknown): Partial<Record<ServiceId, number>> {
  const items = Array.isArray(raw) ? raw.map((item) => String(item ?? '')) : String(raw ?? '').split(/[\n,;，；]+/);
  const out: Partial<Record<ServiceId, number>> = {};
  for (const item of items) {
    const match = item.trim().match(/^([A-Za-z_]+)\s*[=:：＝]\s*(-?\d+(?:\.\d+)?)$/);
    if (!match) continue;
    const id = match[1]!.toLowerCase();
    const amount = Number(match[2]);
    if (!isServiceId(id) || !Number.isFinite(amount) || amount < 0) continue;
    out[id] = amount;
  }
  return out;
}

export function parsePriceOverrides(raw: unknown): PriceOverrides {
  return parseLines(raw);
}

export function parseCaps(raw: unknown): ServiceCaps {
  const caps: ServiceCaps = {};
  for (const [id, amount] of Object.entries(parseLines(raw))) caps[id as ServiceId] = Math.floor(amount);
  return caps;
}

export function unitPriceCny(service: ServiceId, opts: Partial<PriceOptions> = {}): number {
  const override = opts.overrides?.[service];
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) return override;
  const builtin = BUILTIN_PRICES[service];
  if (!builtin) return 0;
  return builtin.currency === 'CNY' ? builtin.amount : round(builtin.amount * exchangeRateOf(opts.exchangeRate), 4);
}

export function costOf(service: ServiceId, calls: number, opts: PriceOptions): number {
  const count = Number(calls);
  if (!Number.isFinite(count) || count <= 0) return 0;
  const price = unitPriceCny(service, opts);
  if (price <= 0) return 0;
  return round((count / 1000) * price, 4);
}

export function formatMoney(amount: number): string {
  const value = Number(amount);
  return `¥${round(Number.isFinite(value) && value > 0 ? value : 0, 2).toFixed(2)}`;
}

export interface UsageSummary {
  days: Array<{ date: string; calls: number; cost: number }>;
  byService: Array<{ id: string; calls: number; cost: number }>;
  byTool: Array<{ tool: string; calls: number }>;
  total: { calls: number; cost: number };
}

function dateKey(ts: number): string {
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function costSince(db: StorageService['db'], since: number, service?: ServiceId | string): number {
  try {
    const row = service
      ? db.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM ext_research_calls WHERE ts >= ? AND service = ?').get(since, service)
      : db.prepare('SELECT COALESCE(SUM(cost), 0) AS c FROM ext_research_calls WHERE ts >= ?').get(since);
    return Number((row as { c: number }).c) || 0;
  } catch {
    return 0;
  }
}

export function callsSince(db: StorageService['db'], since: number, service?: ServiceId | string): number {
  try {
    // 连通性测试与即时试跑不算真实月配额（test/try 由本插件写入）。
    const row = service
      ? db.prepare("SELECT COUNT(*) AS c FROM ext_research_calls WHERE ts >= ? AND service = ? AND tool NOT IN ('test','try')").get(since, service)
      : db.prepare("SELECT COUNT(*) AS c FROM ext_research_calls WHERE ts >= ? AND tool NOT IN ('test','try')").get(since);
    return Number((row as { c: number }).c) || 0;
  } catch {
    return 0;
  }
}

export function successCallsSince(db: StorageService['db'], since: number): number {
  try {
    const row = db.prepare('SELECT COUNT(*) AS c FROM ext_research_calls WHERE ts >= ? AND ok = 1').get(since);
    return Number((row as { c: number }).c) || 0;
  } catch {
    return 0;
  }
}

export function summarizeUsage(db: StorageService['db'], days = 30): UsageSummary {
  const span = Math.max(1, Math.min(90, Number(days) || 30));
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (span - 1));
  const byDay = new Map<string, { calls: number; cost: number }>();
  const byService = new Map<string, { calls: number; cost: number }>();
  const byTool = new Map<string, number>();
  let calls = 0;
  let cost = 0;
  try {
    const rows = db
      .prepare('SELECT ts, service, tool, ok, cost FROM ext_research_calls WHERE ts >= ?')
      .all(start.getTime()) as Array<{ ts: number; service: string; tool: string; ok: number; cost: number }>;
    for (const row of rows) {
      if (!row.ok) continue;
      const date = dateKey(Number(row.ts));
      const day = byDay.get(date) ?? { calls: 0, cost: 0 };
      day.calls += 1;
      day.cost += Number(row.cost) || 0;
      byDay.set(date, day);
      const service = byService.get(row.service) ?? { calls: 0, cost: 0 };
      service.calls += 1;
      service.cost += Number(row.cost) || 0;
      byService.set(row.service, service);
      byTool.set(row.tool, (byTool.get(row.tool) ?? 0) + 1);
      calls += 1;
      cost += Number(row.cost) || 0;
    }
  } catch {
    /* 表不存在时返回空统计 */
  }
  const daysOut: Array<{ date: string; calls: number; cost: number }> = [];
  for (let i = 0; i < span; i++) {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    const key = dateKey(day.getTime());
    daysOut.push({ date: key, ...(byDay.get(key) ?? { calls: 0, cost: 0 }) });
  }
  return {
    days: daysOut,
    byService: [...byService.entries()].map(([id, value]) => ({ id, ...value })),
    byTool: [...byTool.entries()].map(([tool, value]) => ({ tool, calls: value })),
    total: { calls, cost },
  };
}

export type AvailabilityCode = 'ok' | 'off' | 'nokey' | 'circuit' | 'cap' | 'budget';

export interface ServiceAvailability {
  ok: boolean;
  code: AvailabilityCode;
  message: string;
}

export interface BudgetOptions {
  dailyLimit: number;
  monthlyLimit: number;
  caps: Partial<Record<ServiceId, number>>;
  circuitThreshold: number;
  cooldownMs: number;
  exchangeRate: number;
  overrides: Partial<Record<ServiceId, number>>;
  stats: {
    costSince(since: number, service?: ServiceId | string): number;
    callsSince(since: number, service?: ServiceId | string): number;
  };
  now?: () => number;
}

export interface CircuitState {
  open: boolean;
  until: number;
  failures: number;
}

export class BudgetGuard {
  private readonly opts: BudgetOptions;
  private readonly inFlight = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private readonly openUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(opts: BudgetOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  unitCost(service: ServiceId): number {
    return costOf(service, 1, { exchangeRate: this.opts.exchangeRate, overrides: this.opts.overrides });
  }

  private inFlightCost(): number {
    let total = 0;
    for (const [service, count] of this.inFlight) total += this.unitCost(service as ServiceId) * count;
    return total;
  }

  dayStart(now = this.now()): number {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  monthStart(now = this.now()): number {
    const date = new Date(now);
    date.setDate(1);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  circuit(service: ServiceId): CircuitState {
    const until = this.openUntil.get(service) ?? 0;
    return { open: until > this.now(), until, failures: this.failures.get(service) ?? 0 };
  }

  check(service: ServiceId, opts: { enabled: boolean; configured: boolean }): ServiceAvailability {
    if (!opts.enabled) return { ok: false, code: 'off', message: '已关闭' };
    if (!opts.configured) return { ok: false, code: 'nokey', message: '未配置 Key 或地址' };
    const circuit = this.circuit(service);
    if (circuit.open) {
      const seconds = Math.max(1, Math.ceil((circuit.until - this.now()) / 1_000));
      return { ok: false, code: 'circuit', message: `连续失败后暂停中（约 ${seconds} 秒后重试）` };
    }
    const cap = this.opts.caps[service] ?? 0;
    if (cap > 0) {
      const used = this.opts.stats.callsSince(this.monthStart(), service) + (this.inFlight.get(service) ?? 0);
      if (used >= cap) return { ok: false, code: 'cap', message: `本月调用已达上限（${used}/${cap}）` };
    }
    const unit = this.unitCost(service);
    if (this.opts.dailyLimit > 0) {
      const spent = this.opts.stats.costSince(this.dayStart()) + this.inFlightCost();
      if (unit > 0 && spent + unit > this.opts.dailyLimit + 1e-9) {
        return { ok: false, code: 'budget', message: '已达到今日费用上限' };
      }
    }
    if (this.opts.monthlyLimit > 0) {
      const spent = this.opts.stats.costSince(this.monthStart()) + this.inFlightCost();
      if (unit > 0 && spent + unit > this.opts.monthlyLimit + 1e-9) {
        return { ok: false, code: 'budget', message: '已达到本月费用上限' };
      }
    }
    return { ok: true, code: 'ok', message: '正常' };
  }

  hold(service: ServiceId): void {
    this.inFlight.set(service, (this.inFlight.get(service) ?? 0) + 1);
  }

  release(service: ServiceId): void {
    const next = (this.inFlight.get(service) ?? 0) - 1;
    if (next > 0) this.inFlight.set(service, next);
    else this.inFlight.delete(service);
  }

  recordFailure(service: ServiceId): void {
    const failures = (this.failures.get(service) ?? 0) + 1;
    this.failures.set(service, failures);
    if (this.opts.circuitThreshold > 0 && failures >= this.opts.circuitThreshold) {
      this.openUntil.set(service, this.now() + this.opts.cooldownMs);
      this.failures.set(service, 0);
    }
  }

  recordSuccess(service: ServiceId): void {
    this.failures.delete(service);
    this.openUntil.delete(service);
  }

  reset(service?: ServiceId): void {
    if (service) {
      this.failures.delete(service);
      this.openUntil.delete(service);
      return;
    }
    this.failures.clear();
    this.openUntil.clear();
  }

  snapshot(): { todayCost: number; monthCost: number; dailyLimit: number; monthlyLimit: number; inFlight: number } {
    return {
      todayCost: this.opts.stats.costSince(this.dayStart()),
      monthCost: this.opts.stats.costSince(this.monthStart()),
      dailyLimit: this.opts.dailyLimit,
      monthlyLimit: this.opts.monthlyLimit,
      inFlight: this.inFlightCost(),
    };
  }
}
