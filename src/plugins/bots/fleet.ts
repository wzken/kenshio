import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context, WebuiService } from '../../contracts.ts';
import { SECRET_PLACEHOLDER } from '../../plugin-kit.ts';
import { readSavedPluginConfigs } from '../../runtime/plugin-config-file.ts';
import type { AdapterLifecycleService } from '../adapter-lifecycle.ts';
import { testTelegramConnection } from '../adapter-telegram/index.ts';
import { CoreConfigActivationError, fillSchemaDefaults, filterConfigBySchema, redactSchemaSecrets } from '../webui/plugin-utils.ts';
import { BotError, identity, keyOf, openBotStore, parseBot, platforms, type BotRecord, type Fields, type Platform } from './store.ts';

const bodyError = () => ({ error: '请求格式无效或过大，请检查机器人参数' });
export const BOT_ROUTES = [
  { method: 'GET', path: '/api/bots' },
  { method: 'POST', path: '/api/bots', maxBodyBytes: 64 * 1024, bodyError },
  { method: 'DELETE', path: '/api/bots', maxBodyBytes: 1024, bodyError },
  { method: 'POST', path: '/api/bots/test', maxBodyBytes: 64 * 1024, bodyError },
] as const;
type Lifecycle = AdapterLifecycleService[Platform];
const defaultNames = { onebot: 'QQ · OneBot v11', telegram: 'Telegram Bot' };

export function createBotFleet(ctx: Context, dataDir: string, defaults: AdapterLifecycleService,
  create: (platform: Platform, id: string) => Lifecycle) {
  const store = openBotStore(dataDir);
  const running = new Map<string, Lifecycle>();
  const revisions = new Map<string, { record: BotRecord; stamp: string }>();
  let pending = Promise.resolve();
  let stopped = false;
  let closing: Promise<void> | undefined;

  function revision(record: BotRecord) {
    const key = keyOf(record);
    const prior = revisions.get(key);
    if (prior && isDeepStrictEqual(prior.record, record)) return prior.stamp;
    const stamp = randomUUID();
    revisions.set(key, { record, stamp });
    return stamp;
  }

  function records() {
    const saved = readSavedPluginConfigs(path.join(dataDir, 'plugin-configs.json'));
    const primary = (['onebot', 'telegram'] as const).map(platform => {
      const config = saved?.[`adapter-${platform}`]?.config;
      return { platform, id: 'default', name: defaultNames[platform], config: config ?? {}, configured: config !== undefined };
    });
    return [...primary, ...store.snapshot.instances.map(bot => ({ ...bot, configured: true }))];
  }

  function list() {
    return { bots: records().map(record => {
      const { platform, id, name, configured, config } = record;
      const life = id === 'default' ? defaults[platform] : running.get(keyOf(record));
      const schema = platforms[platform];
      const safe = fillSchemaDefaults(schema, redactSchemaSecrets(schema, filterConfigBySchema(schema, config)));
      const detail = life?.connection();
      const failed = life?.status().status === 'failed';
      return { platform, id, name, configured, config: safe, revision: revision(record),
        state: failed ? 'error' : detail?.state ?? 'unavailable',
        ...(failed ? { error: '连接异常，请检查接入参数和运行日志' } : {}),
        ...(detail && 'botUsername' in detail ? { botUsername: detail.botUsername ?? undefined,
          botId: detail.botId ?? undefined, lastPollAt: detail.lastPollAt ?? undefined,
          ...(detail.lastError ? { error: detail.lastError } : {}) } : {}) };
    }) };
  }

  async function mutate(body: Fields, remove: boolean) {
    if (stopped) throw new BotError('机器人服务正在关闭', 503);
    const { platform, id } = identity(body);
    const key = keyOf({ platform, id });
    const all = records();
    const old = all.find(item => keyOf(item) === key);
    if (body.revision !== (old ? revision(old) : '')) throw new BotError('配置已经更新，请刷新后重试', 409);
    if (remove && (id === 'default' || !old)) throw new BotError('只能移除已有的附加机器人');
    const next = remove ? undefined : parseBot(body, old?.config);
    if (next && platform === 'telegram' && next.config.enabled === true && all.some(other =>
      other.platform === platform && other.id !== id && other.config.enabled === true &&
      String(other.config.botToken ?? '').trim() === String(next.config.botToken ?? '').trim())) {
      throw new BotError('该 Telegram 机器人已启用，请勿重复轮询', 409);
    }
    if (id === 'default' && next) {
      const result = await ctx.pluginManager.savePluginConfig(`adapter-${platform}`, next.config, old?.config);
      if (result.activationFailed || result.error) {
        throw new BotError(result.restored && result.diskRestored
          ? '连接失败，已恢复原配置和连接。请检查地址、凭据或端口占用。'
          : '应用失败，请刷新并检查运行状态与已保存配置。', 409);
      }
      if (result.requiresRestart) throw new BotError('配置已保存，服务不可用，请重新启动', 503);
      return { ok: true };
    }
    store.check();
    const { instances, retired } = store.snapshot;
    if (retired.includes(key)) throw new BotError('此实例标识已停用，请重新添加机器人', 409);
    if (!old && instances.length >= 64) throw new BotError('附加机器人数量已达上限');
    const life = running.get(key) ?? create(platform, id);
    // Validate an actual handshake (or listener bind) before committing the file.
    // Removal first transitions to a disabled instance so a failed write is reversible.
    try {
      await life.hotReload(next?.config ?? (platform === 'onebot' ? { mode: 'disabled' } : { enabled: false }));
    } catch (error) {
      if (!old) await life.stop();
      const restored = error instanceof CoreConfigActivationError && error.restored;
      throw new BotError(!old ? '未能建立连接，请检查地址、令牌或端口占用。配置未保存。'
        : restored ? '未能应用修改，已恢复原连接，配置未更改。' : '应用失败，原配置仍在，请检查连接状态。', 409);
    }
    try {
      const changed = instances.filter(row => keyOf(row) !== key);
      if (next) changed.splice(old ? instances.findIndex(row => keyOf(row) === key) : changed.length, 0, next);
      store.save({ version: 1, instances: changed, retired: next ? retired : [...retired, key] });
    } catch (error) {
      try {
        if (old) await life.hotReload(old.config);
        else await life.stop();
      } catch { throw new BotError('写入和恢复均失败，请检查运行日志和磁盘', 503); }
      throw error instanceof BotError ? error : new BotError('无法保存实例，已撤销本次变更', 503);
    }
    if (next) running.set(key, life);
    else {
      running.delete(key);
      revisions.delete(key);
      await life.stop();
    }
    return { ok: true };
  }

  async function handle(method: string, url: string, body: Fields) {
    if (method === 'GET') { await pending; return list(); }
    if (url === '/api/bots/test') {
      const target = identity(body);
      if (target.platform !== 'telegram') throw new BotError('仅支持 Telegram 连通性测试');
      const saved = records().find(row => keyOf(row) === keyOf(target));
      const draft = body.config;
      if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new BotError('请提供待测试的配置');
      const { botToken, apiBaseUrl } = draft as Fields;
      // Passing a saved token explicitly would bypass the transport's same-base rule.
      return testTelegramConnection(saved?.config ?? {}, {
        apiBaseUrl, botToken: botToken === SECRET_PLACEHOLDER ? undefined : botToken,
      });
    }
    const result = pending.then(() => mutate(body, method === 'DELETE'));
    pending = result.then(() => {}, () => {});
    return result;
  }
  return {
    connections() {
      return [
        { adapter: 'onebot', name: defaultNames.onebot, life: defaults.onebot },
        { adapter: 'telegram', name: defaultNames.telegram, life: defaults.telegram },
        ...store.snapshot.instances.map(bot => ({ adapter: `${bot.platform}-${bot.id}`, name: bot.name, life: running.get(keyOf(bot)) })),
      ].map(({ adapter, name, life }) => ({ adapter, name,
        state: life?.status().status === 'failed' ? 'error' : life?.connection()?.state ?? 'unavailable' }));
    },
    async start() {
      for (const bot of store.snapshot.instances) {
        const life = create(bot.platform, bot.id);
        running.set(keyOf(bot), life);
        await life.start(bot.config);
      }
    },
    stop() {
      stopped = true;
      return closing ??= pending.then(async () => {
        const results = await Promise.allSettled([...running.values()].map(life => life.stop()));
        running.clear();
        revisions.clear();
        if (results.some(r => r.status === 'rejected')) throw new Error('未能释放所有机器人连接');
      });
    },
    register(webui: WebuiService, owner: string) {
      for (const { method, path: url } of BOT_ROUTES) {
        webui.registerRoute(owner, method, url, async (req, res) => {
          try {
            const data = await handle(method, url, req.body ?? {});
            res.writeHead?.(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
            res.end?.(JSON.stringify(data));
          } catch (error) {
            const info = error instanceof BotError ? error : new BotError('机器人配置暂不可用，请刷新或查看服务日志', 503);
            res.writeHead?.(info.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end?.(JSON.stringify({ error: info.message }));
          }
        });
      }
    },
  };
}
