import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  writeJsonAtomic,
  type Context,
  type PlatformManager,
  type PlatformNoticeEvent,
  type PluginConfigSchema,
  type WebuiRequest,
  type WebuiResponse,
  type WebuiService,
} from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('ext-qq-notify', ['pipeline'], setup);

export const schema: PluginConfigSchema = {
  title: 'QQ 申请 / 邀请管理员通知',
  fields: {
    enabled: { type: 'boolean', label: '启用管理员私聊通知', default: true },
    notifyKinds: {
      type: 'string[]',
      label: '通知事件类型',
      default: ['friend_request', 'group_request'],
      help: '对应 bot/platform-event 的 kind；群邀请通常也是 group_request。',
    },
    notifyMessage: {
      type: 'string',
      label: '通知模板（可用 {kind} {userId} {groupId} {comment} {flag}）',
      default: '[QQ通知] {kind}：用户 {userId} 群 {groupId} 验证信息 {comment}',
    },
  },
};

interface NotifyConfig { enabled?: unknown; notifyKinds?: unknown; notifyMessage?: unknown; __dataDir?: unknown }

/**
 * 从**已鉴权的 WebUI 请求**里派生真实来源标识（v2.1.10）。
 *
 * 这里只取会话 token 的 SHA-256 前 16 位做伪名：既能区分不同登录会话、
 * 写进 `ext-qq-actions` 的审计，又不会把 token 原文广播给其它插件。
 * 取不到 token 时 `authenticated:false`——下游 `qq/actions-control#decide`
 * 会因此 fail-closed，而不是像旧实现那样用硬编码 `'qq-social'` 放行。
 */
function requestActor(req: WebuiRequest): { id: string; source: 'webui'; authenticated: boolean } {
  const headers = req.headers ?? {};
  let token = '';
  const custom = headers['x-kenshio-token'];
  if (typeof custom === 'string' && custom.trim()) token = custom.trim();
  if (!token) {
    const authorization = headers.authorization;
    const match = typeof authorization === 'string' ? authorization.match(/^Bearer\s+(\S+)$/i) : null;
    if (match?.[1]) token = match[1];
  }
  if (!token) {
    const cookie = headers.cookie;
    if (typeof cookie === 'string') {
      for (const part of cookie.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        if (part.slice(0, eq).trim() !== 'kenshio_session') continue;
        try {
          const decoded = decodeURIComponent(part.slice(eq + 1).trim()).trim();
          if (decoded) token = decoded;
        } catch {
          // 非法编码：按无 token 处理（fail-closed）
        }
      }
    }
  }
  if (!token) return { id: '', source: 'webui', authenticated: false };
  const digest = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
  return { id: `webui:session#${digest}`, source: 'webui', authenticated: true };
}

function requestKey(platform: string, kind: string, reference: string): string {
  // Keep existing default-account WebUI links valid.
  return `${platform === 'onebot' ? '' : `${platform}:`}${kind}:${reference}`;
}

function isQQSource(ctx: Context, platformId: string): boolean {
  if (platformId === 'onebot' || platformId === 'milky' || platformId === 'qq') return true;
  const instance = /^onebot-([a-z][a-z0-9_]{0,23})$/.exec(platformId)?.[1];
  return Boolean(instance && ctx.get('platform')?.listAdapters().some((adapter) =>
    adapter.id === platformId && adapter.network === `qq-${instance}`));
}

// Only these parameter-free reads may reach OneBot from the diagnostics page.
const READS = ['get_version_info', 'get_login_info', 'get_status', 'can_send_image', 'can_send_record'] as const;
type ReadAction = typeof READS[number];
type ReadResult = { data: Record<string, unknown>; issue?: 'timeout' | 'disconnected' | 'failed' | 'unavailable' | 'disabled' | 'unsupported' };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function reported(value: unknown) {
  return typeof value === 'string' ? value.trim().slice(0, 80) || null : null;
}

async function inspectQQ(ctx: Context, signal: AbortSignal) {
  const platform = ctx.get('platform');
  const fleet = ctx.get('adapterLifecycle')?.connections?.() ?? [];
  const isOneBot = (id: string) => /^onebot(?:-[a-z][a-z0-9_]{0,23})?$/.test(id);
  const adapters = new Map(platform?.listAdapters().filter(({ id, network }) =>
    isOneBot(id) && network === `qq${id.slice('onebot'.length)}`).map(adapter => [adapter.id, adapter]));
  const connections = new Map(fleet.filter(item => isOneBot(item.adapter)).map(item => [item.adapter, item]));
  const ids = new Set([...connections.keys(), ...adapters.keys()]);
  const tools = ctx.pipeline.listTools().filter(tool => tool.plugin === 'ext-qq-actions');
  const actions = new Set<string>();
  for (const { spec } of tools) {
    const values = record(record(spec.parameters.properties).action).enum;
    if (Array.isArray(values)) for (const value of values) if (typeof value === 'string') actions.add(value);
  }

  const instances = await Promise.all([...ids].map(async id => {
    const connection = connections.get(id);
    const adapter = adapters.get(id);
    const state = connection?.state ?? 'unknown';
    const probe = async (action: ReadAction): Promise<ReadResult> => {
      if (!platform || !adapter || (state !== 'connected' && state !== 'unknown') ||
          !adapter.capabilities.actions.includes(action)) return { data: {}, issue: 'unavailable' };
      try {
        // The native adapter only resolves successful envelopes, returning their data field.
        const data = record(await platform.callRawAction(id, action, {}, { timeoutMs: 2500, signal }));
        if (data.status === 'failed' || data.ok === false || (data.retcode !== undefined && data.retcode !== 0)) {
          return { data: {}, issue: 'failed' };
        }
        return { data };
      } catch (err) {
        const code = record(err).code;
        if (code === 'ACTION_DISABLED') return { data: {}, issue: 'disabled' };
        if (code === 'ACTION_UNSUPPORTED') return { data: {}, issue: 'unsupported' };
        if (code === 'ACTION_TIMEOUT') return { data: {}, issue: 'timeout' };
        if (code === 'ADAPTER_DISCONNECTED' || code === 'ADAPTER_UNKNOWN') return { data: {}, issue: 'disconnected' };
        return { data: {}, issue: 'failed' };
      }
    };
    const results = await Promise.all(READS.map(probe));
    const [version, login, status, image, voice] = results.map(result => result.data);
    const account = login.user_id;
    const userId = (typeof account === 'string' || Number.isSafeInteger(account)) && /^[1-9]\d{0,19}$/.test(String(account))
      ? String(account) : null;
    const bool = (value: unknown) => typeof value === 'boolean' ? value : null;
    const disconnected = results.some(result => result.issue === 'disconnected');
    return {
      id, name: connection?.name ?? id, state: disconnected ? 'disconnected' : state,
      registered: Boolean(adapter), accessible: !disconnected && results.some(result => Object.keys(result.data).length > 0),
      appName: reported(version.app_name), appVersion: reported(version.app_version),
      protocol: reported(version.protocol_version), userId, online: bool(status.online), good: bool(status.good),
      image: bool(image.yes), voice: bool(voice.yes),
      issues: results.flatMap((result, i) => result.issue ? [{ action: READS[i], reason: result.issue }] : []),
    };
  }));
  return { ok: true, platformAvailable: Boolean(platform), checkedAt: Date.now(), instances,
    tools: tools.length, actions: actions.size };
}

interface RequestItem {
  id: string;
  /** 短数字 id：只用于模型可读列表，避免把长 flag 暴露给上下文。 */
  requestId?: number;
  kind: string;
  platform: string;
  userId?: string;
  nickname?: string;
  groupId?: string;
  groupName?: string;
  comment: string;
  flag: string;
  messageId?: string;
  subType?: string;
  at: number;
  status: 'pending' | 'approved' | 'rejected';
  handledAt?: number;
  handledBy?: string;
  rejectReason?: string;
}

function setup(ctx: Context, config: NotifyConfig = {}): void {
  if (config.enabled === false) return;
  const kinds = new Set((Array.isArray(config.notifyKinds) ? config.notifyKinds : ['friend_request', 'group_request']).map(String));
  const template = typeof config.notifyMessage === 'string' && config.notifyMessage.trim()
    ? config.notifyMessage
    : '[QQ通知] {kind}：用户 {userId} 群 {groupId} 验证信息 {comment}';
  const dataDir = typeof config.__dataDir === 'string' ? config.__dataDir : ctx.get('storage')?.dataDir ?? 'data';
  const requestsFile = path.join(dataDir, 'plugin-data', 'ext-qq-notify', 'requests.json');
  const seen = new Map<string, number>();
  const handling = new Set<string>();
  const TTL = 10 * 60_000;
  let requestSeq = 1;

  const loadRequests = (): RequestItem[] => {
    try {
      const raw = JSON.parse(fs.readFileSync(requestsFile, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return [];
      return raw.filter((item): item is RequestItem => Boolean(item && typeof item.id === 'string' && typeof item.kind === 'string'))
        .map((item) => ({ ...item, status: item.status === 'approved' || item.status === 'rejected' ? item.status : 'pending' }));
    } catch { return []; }
  };
  const saveRequests = (list: RequestItem[]): void => {
    try {
      fs.mkdirSync(path.dirname(requestsFile), { recursive: true });
      writeJsonAtomic(requestsFile, list.slice(-200));
    } catch { /* 通知不因落盘失败中断 */ }
  };
  const saveRequest = (item: RequestItem): void => {
    const list = loadRequests().filter((r) => !(r.platform === item.platform && r.kind === item.kind && r.flag === item.flag));
    if (!Number.isInteger(item.requestId) || (item.requestId ?? 0) <= 0) item.requestId = requestSeq++;
    list.push(item);
    saveRequests(list);
  };

  // 重启后预热去重键：pending 申请不应因为进程重启再通知一遍。
  const initialRequests = loadRequests();
  for (const item of initialRequests) {
    if (Number.isInteger(item.requestId) && (item.requestId ?? 0) >= requestSeq) {
      requestSeq = (item.requestId ?? 0) + 1;
    }
    if (item.status !== 'pending') continue;
    seen.set(requestKey(item.platform, item.kind, item.messageId || item.flag || item.userId || ''), item.at || Date.now());
  }
  let backfilledRequestIds = false;
  for (const item of initialRequests) {
    if (Number.isInteger(item.requestId) && (item.requestId ?? 0) > 0) continue;
    item.requestId = requestSeq++;
    backfilledRequestIds = true;
  }
  if (backfilledRequestIds) saveRequests(initialRequests);

  const admins = (platformId: string): Set<string> => {
    const uids = new Set<string>();
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'admins.json'), 'utf8')) as unknown;
      if (!Array.isArray(raw)) return uids;
      const auth = ctx.get('auth');
      for (const item of raw as unknown[]) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        if (entry.platform === platformId && typeof entry.uid === 'string' && entry.uid.length > 0) {
          if (auth ? auth.isAdmin({ platform: platformId, senderId: entry.uid }) : !platformId.startsWith('onebot-')) {
            uids.add(entry.uid);
          }
        }
      }
    } catch { uids.clear(); }
    return uids;
  };

  ctx.on('bot/platform-event', (ev: PlatformNoticeEvent) => {
    if (!ev || !kinds.has(ev.kind) || !isQQSource(ctx, ev.platform)) return;
    const raw = (ev.raw ?? {}) as Record<string, unknown>;
    const key = requestKey(ev.platform, ev.kind, String(ev.messageId ?? raw.flag ?? ev.userId ?? ''));
    const now = Date.now();
    for (const [k, ts] of seen) if (now - ts > TTL) seen.delete(k);
    if (seen.has(key)) return;
    seen.set(key, now);
    const comment = String(raw.comment ?? '').slice(0, 500);
    saveRequest({
      id: key,
      kind: ev.kind,
      platform: ev.platform,
      userId: ev.userId,
      nickname: String(raw.nickname ?? raw.sender_name ?? raw.card ?? '').trim() || undefined,
      groupId: ev.groupId,
      groupName: String(raw.group_name ?? '').trim() || undefined,
      comment,
      flag: String(raw.flag ?? ''),
      ...(ev.messageId ? { messageId: ev.messageId } : {}),
      subType: String(raw.sub_type ?? '').trim() || undefined,
      at: now,
      status: 'pending',
    });
    const text = template
      .replace('{kind}', ev.kind)
      .replace('{userId}', String(ev.userId ?? ''))
      .replace('{groupId}', String(ev.groupId ?? ''))
      .replace('{comment}', comment)
      .replace('{flag}', String(raw.flag ?? ''));
    const platform = ctx.get('platform') as PlatformManager | undefined;
    if (!platform) return;
    for (const uid of admins(ev.platform)) {
      void platform.deliverToSession(ev.platform, `private:${uid}`, text).catch(() => {});
    }
  });

  /** 平台返回失败但 HTTP/RPC 本身没抛错时，仍不得把申请标记为已处理。 */
  const platformFailed = (result: unknown): string | undefined => {
    if (!result || typeof result !== 'object') return undefined;
    const record = result as Record<string, unknown>;
    if (record.status === 'failed' || record.status === 'error') return '平台返回 status=failed';
    const data = record.data && typeof record.data === 'object' ? record.data as Record<string, unknown> : {};
    const retcode = record.retcode ?? data.retcode;
    if (typeof retcode === 'number' && retcode !== 0) return `平台返回 retcode=${retcode}`;
    if (typeof retcode === 'string' && retcode !== '' && retcode !== '0') return `平台返回 retcode=${retcode}`;
    return undefined;
  };

  const handleRequest = async (
    id: string,
    approve: boolean,
    reason: string,
    handledBy = 'webui',
  ): Promise<Record<string, unknown>> => {
    if (handling.has(id)) return { ok: false, error: '该申请正在处理中，请稍后刷新重试。' };
    handling.add(id);
    try {
      const item = loadRequests().find((request) => request.id === id);
      if (!item) return { ok: false, error: '申请不存在或已被清理。' };
      if (item.status !== 'pending') return { ok: false, error: `该申请已处理（${item.status === 'approved' ? '已同意' : '已拒绝'}）。` };
      const action = item.kind === 'friend_request' ? 'set_friend_add_request' : 'set_group_add_request';
      const remark = String(reason ?? '').trim().slice(0, 200);
      const params = item.kind === 'friend_request'
        ? { flag: item.flag, approve, ...(approve && remark ? { remark } : {}) }
        : { flag: item.flag, sub_type: item.subType || 'add', approve, ...(!approve && remark ? { reason: remark } : {}), ...(approve && remark ? { remark } : {}) };
      try {
        const platform = ctx.get('platform') as PlatformManager | undefined;
        if (!platform) return { ok: false, error: '平台枢纽未装配，无法处理申请。' };
        if (!isQQSource(ctx, item.platform)) return { ok: false, error: '原 QQ 适配器不可用，申请未处理。' };
        const result = await platform.callRawAction(item.platform, action, params, { timeoutMs: 8000 });
        const failed = platformFailed(result);
        if (failed) return { ok: false, error: `${failed}；申请未标记已处理，请稍后重试。` };
        const list = loadRequests();
        const current = list.find((request) => request.id === id && request.requestId === item.requestId
          && request.platform === item.platform && request.kind === item.kind && request.flag === item.flag && request.at === item.at);
        if (!current || current.status !== 'pending') {
          return { ok: false, error: '平台已处理，但本地申请状态已变化，请刷新列表。' };
        }
        current.status = approve ? 'approved' : 'rejected';
        current.handledAt = Date.now();
        current.handledBy = String(handledBy || 'webui').slice(0, 80);
        if (!approve && remark) current.rejectReason = remark;
        saveRequests(list);
        return { ok: true, request: current };
      } catch (error) {
        console.error('[ext-qq-notify] handle failed', error);
        return { ok: false, error: '平台处理失败，请稍后重试；若持续失败请查看服务端日志。' };
      }
    } finally {
      handling.delete(id);
    }
  };

  ctx.pipeline.registerTool({
    name: 'qq_requests', slashCommand: 'qq-requests', scope: 'all', adminOnly: true, resident: false, timeoutMs: 5_000,
    triggers: ['申请', '加群', '好友申请', '入群申请', '验证消息'],
    description: '查看最近好友/入群申请（只读；审批请到控制台「QQ 社交与感知」）',
    parameters: { type: 'object', properties: { input: { type: 'string' } } },
    async execute(args: Record<string, unknown>, { event }) {
      const sub = String(args?.input ?? 'list').trim().split(/\s+/)[0] || 'list';
      const list = loadRequests().filter((item) => item.platform === (event?.platform ?? 'onebot'));
      if (sub === 'clear') return '申请列表为只读；如需清理请到「QQ 社交与感知」控制台。';
      if (sub !== 'list') return '用法：/qq-requests list';
      if (list.length === 0) return '最近没有好友/入群申请。';
      return list.slice(-20).reverse().map((r) =>
        `[request_id=${r.requestId ?? '-'}] [${r.kind}] 用户 ${r.userId ?? '-'} 群 ${r.groupId ?? '-'} 状态=${r.status} 验证：${r.comment || '-'}`,
      ).join('\n');
    },
  });

  const webui = ctx.get('webui') as WebuiService | undefined;
  if (!webui) return;
  webui.registerPage({
    pluginName: name,
    title: 'QQ 社交与感知',
    group: 'extension',
    icon: '🤝',
    tooltip: 'OneBot 能力检测、申请审批与 QQ 事件感知时间线',
    view: 'qq-social',
  });
  const route = (method: string, subPath: string, handler: (req: WebuiRequest) => unknown): void => {
    webui.registerRoute(name, method, subPath, async (req, res: WebuiResponse) => {
      try {
        return await handler(req);
      } catch (error) {
        console.error('[ext-qq-notify] route error', error);
        if (res?.writeHead) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end?.(JSON.stringify({ ok: false, error: 'QQ 社交操作失败，请稍后重试；若持续失败请查看服务端日志。' }));
          return;
        }
        return { ok: false, error: 'QQ 社交操作失败，请稍后重试。' };
      }
    });
  };
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  let checking: ReturnType<typeof inspectQQ> | undefined;
  route('GET', '/diagnostics', () => {
    checking ??= inspectQQ(ctx, lifetime.signal).finally(() => { checking = undefined; });
    return checking;
  });
  route('GET', '/requests', () => {
    const list = loadRequests().sort((a, b) => b.at - a.at);
    return { ok: true, requests: list };
  });
  route('POST', '/requests/:id/handle', async (req) => {
    const id = String(req.params?.id ?? '');
    const action = String(req.body?.action ?? (req.body?.approve === true ? 'approve' : req.body?.approve === false ? 'reject' : ''));
    if (action !== 'approve' && action !== 'reject') return { ok: false, error: 'action 仅支持 approve/reject。' };
    return handleRequest(
      id,
      action === 'approve',
      String(req.body?.reason ?? req.body?.remark ?? '').trim(),
      String(req.body?.handledBy ?? 'webui').slice(0, 80),
    );
  });
  route('POST', '/requests/clear-handled', () => {
    const before = loadRequests();
    const list = before.filter((item) => item.status === 'pending');
    saveRequests(list);
    return { ok: true, removed: before.length - list.length, requests: list };
  });

  const askActions = (op: 'snapshot' | 'audit' | 'decide', payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (value: Record<string, unknown>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({
        ok: false,
        disabled: true,
        error: 'QQ 动作插件未启用；请启用 ext-qq-actions 后重试。',
      }), 2000);
      timer.unref?.();
      ctx.emit('qq/actions-control', {
        op,
        ...payload,
        reply: (state) => finish(state),
      });
    });

  route('GET', '/actions/snapshot', () => askActions('snapshot'));
  route('GET', '/actions/audit', (req) => askActions('audit', {
    ...(typeof req.query?.action === 'string' ? { action: req.query.action } : {}),
    ...(typeof req.query?.groupId === 'string' ? { groupId: req.query.groupId } : {}),
    ...(req.query?.limit !== undefined ? { limit: Number(req.query.limit) } : {}),
    ...(req.query?.offset !== undefined ? { offset: Number(req.query.offset) } : {}),
  }));
  route('POST', '/actions/pending/:id/decide', (req) => askActions('decide', {
    id: String(req.params?.id ?? ''),
    approve: req.body?.approve === true,
    actor: requestActor(req),
  }));
  // 同页代理：扩展页只能访问自身插件路由；sense 通过公开控制事件协作。
  // Tool qq_sense_* 保持 adminOnly=true，普通群聊/提示词注入无法调用。
  const askSense = (op: 'snapshot' | 'configure' | 'clear', config?: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (value: Record<string, unknown>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'QQ 感知插件未启用；请启用 ext-qq-sense 后重试。' }), 2000);
      timer.unref?.();
      ctx.emit('qq/sense-control', {
        op,
        ...(config ? { config } : {}),
        reply: (state) => finish(state),
      });
    });

  route('GET', '/sense', () => askSense('snapshot'));
  route('POST', '/sense-clear', () => askSense('clear'));
  route('PUT', '/sense-config', (req) => askSense('configure', (req.body?.config ?? req.body ?? {}) as Record<string, unknown>));


}
