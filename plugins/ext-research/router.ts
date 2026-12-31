import type { ToolResultDecision } from '#kenshio/sdk';
import { guarded } from './abort.ts';
import { SERVICE_LABELS, isServiceId, type ServiceId } from './budget.ts';
import type { BudgetGuard, ServiceAvailability } from './budget.ts';
import type { CallLedger } from './ledger.ts';
import {
  IMAGE_SERVICES,
  fetchWithService,
  isConfigured,
  searchImagesWithService,
  searchWithService,
  type ImageCandidate,
  type SearchHit,
  type ServiceRuntimeConfig,
} from './providers.ts';

/** 问题类型分道：技术题更适合带文档/版本号的引擎，通用题优先综合质量。 */
export type Lane = 'general' | 'tech' | 'fetch';

export const DEFAULT_ORDERS: Record<Lane, ServiceId[]> = {
  general: ['deepseek', 'bing', 'tavily', 'searxng', 'duckduckgo'],
  tech: ['tavily', 'deepseek', 'bing', 'searxng', 'duckduckgo'],
  fetch: ['deepseek', 'tavily'],
};

const TECH_HINTS = [
  '代码', '编程', '函数', '报错', '异常', '堆栈', '文档', '版本', '漏洞', '补丁',
  '安装', '部署', '配置', '算法', '接口', '数据库', '框架', '依赖', '编译', '调试',
  'github', 'gitlab', 'npm', 'pip', 'docker', 'kubernetes', 'api', 'sdk', 'sql',
  'typescript', 'javascript', 'python', 'java', 'rust', 'golang', 'linux', '源码',
];

export function classifyLane(query: string): Lane {
  const text = String(query ?? '').toLowerCase();
  if (!text) return 'general';
  for (const hint of TECH_HINTS) {
    if (text.includes(hint)) return 'tech';
  }
  return 'general';
}

/** 解析配置里的排序文本，自动补全缺失服务并过滤未知项。 */
export function parseOrder(raw: unknown, fallback: ServiceId[]): ServiceId[] {
  const text = Array.isArray(raw) ? raw.join(',') : String(raw ?? '');
  const seen = new Set<ServiceId>();
  const out: ServiceId[] = [];
  for (const part of text.split(/[\s,，;；]+/)) {
    const id = part.trim().toLowerCase();
    if (isServiceId(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of fallback) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** 给模型的「搜索分工」提示：静态、只依赖配置，不会每次请求漂移（保 KV-Cache）。 */
export function guideText(orders: Record<Lane, ServiceId[]>, enabled: Record<ServiceId, boolean>): string {
  const usable = (order: ServiceId[]) => order.filter((id) => enabled[id]);
  const general = usable(orders.general);
  const tech = usable(orders.tech);
  const lines = ['【搜索分工】web_search 会自动选择引擎，也可以直接用下面优先顺序理解它的行为：'];
  if (general.length > 0) lines.push(`- 新闻/中文/综合类：优先 ${SERVICE_LABELS[general[0]!]}，失败或没结果会自动换下一家`);
  if (tech.length > 0) lines.push(`- 代码/版本/文档/报错等技术类：优先 ${SERVICE_LABELS[tech[0]!]}，同样会自动换家`);
  lines.push('- 需要精读某条结果时用 web_fetch；要完整调研用 deep_research');
  return lines.join('\n');
}

export interface SearchAttempt {
  service: ServiceId;
  status: 'ok' | 'empty' | 'error' | 'timeout' | 'skipped';
  message?: string;
}

export interface SearchOutcome {
  hits: SearchHit[];
  via: ServiceId;
  attempts: SearchAttempt[];
}

export interface ImageSearchOutcome {
  candidates: ImageCandidate[];
  via: ServiceId;
  attempts: SearchAttempt[];
}

/** 所有引擎都失败时抛出：携带逐家尝试记录与「改用谁」建议。 */
export class RouterError extends Error {
  readonly attempts: SearchAttempt[];
  readonly advice: string;

  constructor(message: string, attempts: SearchAttempt[], advice: string) {
    super(message);
    this.name = 'RouterError';
    this.attempts = attempts;
    this.advice = advice;
  }
}

export interface RouterOptions {
  services: Record<ServiceId, ServiceRuntimeConfig>;
  orders: Record<Lane, ServiceId[]>;
  timeoutMs: number;
  count: number;
  needContent: boolean;
  exchangeRate: number;
  priceOverrides: Partial<Record<ServiceId, number>>;
  ledger: CallLedger;
  budget: BudgetGuard;
  fetchImpl?: typeof fetch;
  log: (message: string) => void;
}

export type AvailabilityMap = Record<ServiceId, ServiceAvailability & { enabled: boolean; configured: boolean }>;

interface AttemptRequest {
  tool: string;
  query: string;
  signal?: AbortSignal;
  privateCall?: boolean;
}

interface AttemptResult<T> {
  value: T;
  results: number;
  firstTitle?: string;
  firstUrl?: string;
}

type AttemptOutcome<T> =
  | { ok: true; value: T; via: ServiceId; attempts: SearchAttempt[] }
  | { ok: false; attempts: SearchAttempt[] };

const RESEARCH_TOOLS = new Set(['web_search', 'web_fetch', 'deep_research']);
const FAILURE_HINT = /失败|超时|没有搜到|没搜到|所有搜索引擎/;

/** 工具失败后把「改用谁」写回给模型（参考 DeepDeep 的 `_advise_switch`）。 */
export function buildFailoverFeedback(
  toolName: string,
  result: string,
  adviceFor: (toolName: string) => string,
): ToolResultDecision | undefined {
  if (typeof result !== 'string' || result.length > 4_000) return undefined;
  if (!RESEARCH_TOOLS.has(toolName)) return undefined;
  if (!FAILURE_HINT.test(result)) return undefined;
  const advice = String(adviceFor(toolName) ?? '').trim();
  if (!advice) return undefined;
  if (result.includes(advice)) return undefined;
  return { kind: 'block', feedback: `${result}\n${advice}` };
}

/** 多引擎搜索路由：按分道顺序尝试，失败/没结果自动换下一家，并记账与受预算约束。 */
export class SearchRouter {
  private readonly opts: RouterOptions;

  constructor(opts: RouterOptions) {
    this.opts = {
      ...opts,
      orders: {
        general: parseOrder(opts.orders.general, DEFAULT_ORDERS.general),
        tech: parseOrder(opts.orders.tech, DEFAULT_ORDERS.tech),
        fetch: parseOrder(opts.orders.fetch, DEFAULT_ORDERS.fetch),
      },
    };
  }

  availability(): AvailabilityMap {
    const out = {} as AvailabilityMap;
    for (const id of Object.keys(this.opts.services) as ServiceId[]) out[id] = this.stateOf(id);
    return out;
  }

  order(lane: Lane): ServiceId[] {
    return this.opts.orders[lane];
  }

  guide(): string {
    const enabled = {} as Record<ServiceId, boolean>;
    for (const [id, cfg] of Object.entries(this.opts.services) as Array<[ServiceId, ServiceRuntimeConfig]>) {
      enabled[id] = cfg.enabled !== false && isConfigured(id, cfg);
    }
    return guideText(this.opts.orders, enabled);
  }

  alternatives(service: ServiceId, lane: Lane): ServiceId[] {
    return this.order(lane).filter((id) => id !== service);
  }

  failoverAdvice(toolName: string, exclude: ServiceId[] = []): string {
    const lane: Lane = toolName === 'web_fetch' ? 'fetch' : 'general';
    const names = this.order(lane).filter((id) => {
      if (exclude.includes(id)) return false;
      const cfg = this.opts.services[id];
      if (toolName === 'image_search' && !IMAGE_SERVICES.includes(id)) return false;
      return cfg?.enabled !== false && isConfigured(id, cfg);
    });
    if (names.length === 0) return '暂时没有可用的其他搜索引擎，可以稍后再试，或到「配置文件中心 → 联网研究」检查服务配置。';
    return `可以改用 ${names.slice(0, 3).map((id) => SERVICE_LABELS[id]).join('、')} 再试一次。`;
  }

  /** 每一跳都重新检查预算/熔断，避免并发请求用循环前的快照一起越过上限。 */
  private stateOf(service: ServiceId): ServiceAvailability & { enabled: boolean; configured: boolean } {
    const cfg = this.opts.services[service];
    const enabled = cfg.enabled !== false;
    const configured = isConfigured(service, cfg);
    return { ...this.opts.budget.check(service, { enabled, configured }), enabled, configured };
  }

  private makeServiceOptions(service: ServiceId, signal?: AbortSignal) {
    return {
      ...this.opts.services[service],
      service,
      fetchImpl: this.opts.fetchImpl,
      timeoutMs: this.opts.timeoutMs,
      signal,
    };
  }

  private async tryServices<T>(
    services: ServiceId[],
    request: AttemptRequest,
    invoke: (service: ServiceId, signal: AbortSignal) => Promise<AttemptResult<T>>,
  ): Promise<AttemptOutcome<T>> {
    const { budget, ledger, log } = this.opts;
    const { tool, signal } = request;
    const sensitive = tool === 'deep_research' || request.privateCall;
    const query = sensitive ? '（内容隐藏）' : request.query;
    const attempts: SearchAttempt[] = [];
    for (const service of services) {
      if (signal?.aborted) throw new RouterError('已取消', attempts, '');
      const state = this.stateOf(service);
      if (!state.ok) {
        attempts.push({ service, status: 'skipped', message: state.message });
        continue;
      }
      const started = Date.now();
      budget.hold(service);
      try {
        const timeout = AbortSignal.timeout(Math.floor(this.opts.timeoutMs));
        const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const { value, results, firstTitle, firstUrl } = await guarded(attemptSignal, () => invoke(service, attemptSignal));
        const status = results > 0 ? 'ok' : 'empty';
        attempts.push({ service, status });
        ledger.record({
          tool, service, status, query, ms: Date.now() - started, results,
          cost: status === 'ok' ? budget.unitCost(service) : 0,
          ...(sensitive ? {} : { firstTitle, firstUrl }), attempts,
        });
        if (status === 'ok') {
          budget.recordSuccess(service);
          return { ok: true, value, via: service, attempts };
        }
      } catch (err) {
        const aborted = signal?.aborted === true || (err instanceof Error && ['AbortError', 'TimeoutError'].includes(err.name));
        const status = aborted ? 'timeout' : 'error';
        const error = sensitive ? '请求未完成' : err instanceof Error ? err.message : String(err);
        attempts.push({ service, status, message: error });
        ledger.record({ tool, service, status, query, ms: Date.now() - started, cost: 0, error, attempts });
        if (!aborted) budget.recordFailure(service);
        log(`${tool} via ${service} failed: ${error}`);
      } finally {
        budget.release(service);
      }
    }
    return { ok: false, attempts };
  }

  async search(input: {
    tool: string;
    query: string;
    lane?: Lane;
    count?: number;
    needContent?: boolean;
    oriQuestion?: string;
    preferUnused?: ReadonlySet<ServiceId>;
    unusedOnly?: boolean;
    privateCall?: boolean;
    signal?: AbortSignal;
  }): Promise<SearchOutcome> {
    const query = String(input.query ?? '').trim();
    if (!query) throw new RouterError('搜索关键词为空', [], '给我一个关键词再试。');
    const lane = input.lane ?? classifyLane(query);
    const count = Math.max(1, Math.min(20, Number(input.count) || this.opts.count));
    const order = this.order(lane);
    const services = order.filter((id) => !input.preferUnused?.has(id));
    if (!input.unusedOnly) services.push(...order.filter((id) => input.preferUnused?.has(id)));
    const outcome = await this.tryServices(services, { tool: input.tool, query, signal: input.signal, privateCall: input.privateCall }, async (service, signal) => {
      const hits = await searchWithService({
        ...this.makeServiceOptions(service, signal),
        query,
        count,
        needContent: input.needContent ?? this.opts.needContent,
        oriQuestion: input.oriQuestion,
      });
      return { value: hits, results: hits.length, firstTitle: hits[0]?.title, firstUrl: hits[0]?.url };
    });
    const { attempts } = outcome;
    if (outcome.ok) return { hits: outcome.value, via: outcome.via, attempts };
    const reasons = attempts
      .filter((a) => a.status !== 'skipped')
      .map((a) => `${SERVICE_LABELS[a.service]}：${a.message ?? (a.status === 'empty' ? '没有结果' : '失败')}`)
      .slice(0, 3);
    const skipped = attempts
      .filter((a) => a.status === 'skipped')
      .map((a) => `${SERVICE_LABELS[a.service]}：${a.message ?? '不可用'}`)
      .slice(0, 3);
    const message = reasons.length > 0
      ? `所有搜索引擎都没成功（${reasons.join('；')}）`
      : skipped.length > 0
        ? `所有搜索引擎都不可用（${skipped.join('；')}）`
        : '没有可用的搜索引擎';
    throw new RouterError(message, attempts, this.failoverAdvice(input.tool, attempts.map((item) => item.service)));
  }

  async fetchPage(url: string, opts: { tool?: string; signal?: AbortSignal; privateCall?: boolean } = {}): Promise<{ title: string; content: string; via: ServiceId }> {
    const outcome = await this.tryServices(this.order('fetch'), { tool: opts.tool ?? 'web_fetch', query: url, signal: opts.signal, privateCall: opts.privateCall }, async (service, signal) => {
      const page = await fetchWithService({ ...this.makeServiceOptions(service, signal), url });
      return { value: page, results: 1, firstTitle: page.title, firstUrl: url };
    });
    if (outcome.ok) return { ...outcome.value, via: outcome.via };
    const { attempts } = outcome;
    const reason = attempts.filter((a) => a.status !== 'skipped').map((a) => a.message).join('；');
    throw new RouterError(`网页抓取失败${reason ? `（${reason}）` : ''}`, attempts, this.failoverAdvice('web_fetch', attempts.map((item) => item.service)));
  }

  async searchImages(input: { query: string; count?: number; signal?: AbortSignal; privateCall?: boolean }): Promise<ImageSearchOutcome> {
    const query = String(input.query ?? '').trim();
    if (!query) throw new RouterError('搜图关键词为空', [], '给我一个关键词再试。');
    const count = Math.max(1, Math.min(3, Math.floor(Number(input.count) || 1)));
    const services = this.order('general').filter((id) => IMAGE_SERVICES.includes(id));
    const outcome = await this.tryServices(services, { tool: 'image_search', query, signal: input.signal, privateCall: input.privateCall }, async (service, signal) => {
      const candidates = await searchImagesWithService({ ...this.makeServiceOptions(service, signal), query, count });
      return { value: candidates, results: candidates.length, firstUrl: candidates[0]?.url };
    });
    const { attempts } = outcome;
    if (outcome.ok) return { candidates: outcome.value, via: outcome.via, attempts };
    throw new RouterError(
      `所有图片搜索服务都没成功（${attempts.map((item) => `${SERVICE_LABELS[item.service]}：${item.message ?? item.status}`).join('；')}）`,
      attempts,
      this.failoverAdvice('image_search', attempts.map((item) => item.service)),
    );
  }
}
