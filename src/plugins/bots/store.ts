import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { botInstanceRoute } from '../../engine/scope.ts';
import { findReservedKey, SECRET_PLACEHOLDER, writeJsonAtomic } from '../../plugin-kit.ts';
import { schema as qq } from '../adapter-onebot/index.ts';
import { schema as telegram } from '../adapter-telegram/index.ts';
import { TELEGRAM_API_BASE_URL, validateTelegramApiBaseUrl } from '../adapter-telegram/transport.ts';
import { assertPackageConfig } from '../webui/plugin-package-schema.ts';
import { mergeSchemaSecrets } from '../webui/plugin-utils.ts';

export const platforms = { onebot: qq, telegram };
export type Platform = keyof typeof platforms;
export type Fields = Record<string, unknown>;
export interface BotRecord { platform: Platform; id: string; name: string; config: Fields }
export interface Snapshot { version: 1; instances: BotRecord[]; retired: string[] }
export const keyOf = (bot: Pick<BotRecord, 'platform' | 'id'>) => `${bot.platform}:${bot.id}`;
export class BotError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function identity(body: Fields) {
  const { platform, id } = body;
  if ((platform !== 'onebot' && platform !== 'telegram') || typeof id !== 'string') throw new BotError('机器人标识无效');
  try { botInstanceRoute(platform, id === 'default' ? undefined : id); }
  catch { throw new BotError('机器人标识无效'); }
  return { platform: platform as Platform, id };
}

export function parseConfig(platform: Platform, input: unknown, previous?: Fields) {
  if (!object(input)) throw new BotError('请提供机器人配置');
  const schema = platforms[platform];
  try { assertPackageConfig(schema, input); }
  catch { throw new BotError('机器人配置含未知字段或无效的字段值'); }
  const config = mergeSchemaSecrets(schema, input, previous);
  const secret = platform === 'onebot' ? 'accessToken' : 'botToken';
  if (previous?.[secret] && (input[secret] === undefined || input[secret] === SECRET_PLACEHOLDER)) {
    // A keep marker belongs to the original destination, not just the account.
    const address = platform === 'onebot' ? 'wsUrl' : 'apiBaseUrl';
    const fallback = platform === 'onebot' ? '' : TELEGRAM_API_BASE_URL;
    const endpoint = (fields: Fields) => String(fields[address] ?? fallback).trim();
    if (endpoint(config) !== endpoint(previous)) throw new BotError('修改连接地址时请重新填写令牌');
  }
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647)) {
      throw new BotError('请检查端口、数量及超时时间');
    }
    if (typeof value === 'string' && (value.length > 8192 || /[\r\n\0]/.test(value))) throw new BotError('连接参数过长或包含换行');
    if (key === 'handshakeTimeoutMs' && Number(value) > 60_000) throw new BotError('握手超时不能超过 60 秒');
  }
  if (platform === 'onebot') {
    if (config.mode === undefined && config.wsUrl) throw new BotError('OneBot 连接需要明确指定 mode');
    if (config.mode === 'forward') {
      try {
        const url = new URL(String(config.wsUrl));
        if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error();
      } catch { throw new BotError('请填写 ws:// 或 wss:// 地址，令牌请填入独立凭据栏'); }
    }
    if (config.mode === 'reverse') {
      const port = Number(config.reversePort ?? 6199);
      if (port < 1 || port > 65535 || !String(config.reverseHost ?? '127.0.0.1').trim() ||
          !/^\/[^\s?#]*$/.test(String(config.reversePath ?? '/onebot/v11/ws'))) throw new BotError('请检查反向监听地址、端口和路径');
    }
  } else {
    if (config.enabled && !String(config.botToken ?? '').trim()) throw new BotError('请填写机器人令牌');
    if (typeof config.apiBaseUrl === 'string') {
      try { validateTelegramApiBaseUrl(config.apiBaseUrl); }
      catch { throw new BotError('请输入有效的 Telegram 服务地址'); }
    }
    if (config.pollTimeoutSec !== undefined && (Number(config.pollTimeoutSec) < 5 || Number(config.pollTimeoutSec) > 50)) {
      throw new BotError('长轮询超时范围为 5 至 50 秒');
    }
  }
  return config;
}

export function parseBot(body: Fields, previous?: Fields): BotRecord {
  const { platform, id } = identity(body);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 48 || /[\r\n\0]/.test(name)) throw new BotError('名称长度应为 1 至 48 个字符');
  return { platform, id, name, config: parseConfig(platform, body.config, previous) };
}

// Default adapters keep their historical storage and plugin-manager lock. This file
// owns only additional instances. Deleting a bot never frees its ledger namespace.
export function openBotStore(dataDir: string) {
  const file = path.join(dataDir, 'bot-instances.json');
  const load = (): Snapshot | undefined => {
    try {
      if (!fs.lstatSync(file).isFile()) throw new Error();
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!object(value) || findReservedKey(value) || value.version !== 1 || !Array.isArray(value.instances) ||
        !Array.isArray(value.retired) || value.instances.length > 64 ||
        !value.retired.every(id => typeof id === 'string' && /^(onebot|telegram):[a-z][a-z0-9_]{0,23}$/.test(id))) throw new Error();
      const keys = new Set<string>(value.retired);
      const instances = value.instances.map((row: unknown) => {
        if (!object(row) || !object(row.config) || Object.values(row.config).includes(SECRET_PLACEHOLDER)) throw new Error();
        const bot = parseBot(row);
        if (bot.id === 'default' || keys.has(keyOf(bot))) throw new Error();
        keys.add(keyOf(bot));
        return bot;
      });
      return { version: 1, instances, retired: value.retired };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new BotError('机器人实例配置损坏，请检查后重新启动，原文件未覆盖', 503);
    }
  };
  let persisted = load();
  const check = () => {
    if (!isDeepStrictEqual(persisted, load())) throw new BotError('实例配置已在外部更改，请重新启动后再编辑', 409);
  };
  return {
    get snapshot(): Snapshot { return persisted ?? { version: 1, instances: [], retired: [] }; },
    check,
    save(next: Snapshot) {
      check();
      writeJsonAtomic(file, next);
      persisted = next;
    },
  };
}
