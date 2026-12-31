import { SECRET_KEEP_SENTINEL, validatePluginConfigDraft } from '../../lib/config-validation.ts';
import type { PluginConfigSchema } from '../../types.ts';

export type Platform = 'onebot' | 'telegram';
export interface Bot {
  platform: Platform;
  id: string;
  name: string;
  config: Record<string, unknown>;
  revision: string;
  configured: boolean;
  state: string;
  error?: string;
  botUsername?: string;
  botId?: string;
  lastPollAt?: number;
}

export const labels = { onebot: 'QQ · OneBot v11', telegram: 'Telegram' };
export const botKey = (bot: Bot) => `${bot.platform}:${bot.id}`;
export const listed = (bot: Bot) => bot.id !== 'default' || bot.configured;

export interface Edit { base: Bot; draft: Bot }

// A poll can replace the list and live status, but never the dirty draft or its revision.
export function resolveEditor(bots: Bot[], selected: string, creation?: Bot, edit?: Edit) {
  const instances = bots.filter(listed);
  const pinned = edit?.draft ?? creation;
  const current = bots.find(item => botKey(item) === (pinned ? botKey(pinned) : selected));
  const stale = !!pinned?.revision && current?.revision !== pinned.revision;
  const adding = !!creation || (!instances.length && !edit);
  const live = adding ? undefined : edit ? current : instances.find(item => botKey(item) === selected) ?? instances[0];
  const first = bots.find(item => item.id === 'default');
  const bot = pinned ?? live ?? (first ? newBot(bots, first.platform) : undefined);
  return { instances, adding, live, bot, stale };
}

export function newBot(bots: Bot[], platform: Platform): Bot {
  const primary = bots.find(bot => bot.platform === platform && bot.id === 'default');
  if (!primary) throw new Error('平台配置不可用，请刷新状态后重试。');
  const start = platform === 'onebot' ? { mode: 'forward' } : { enabled: true };
  if (!primary.configured) return { ...primary, config: { ...primary.config, ...start } };
  // Use an independent id, never a display name or a reusable list position.
  const id = `bot_${Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  return { platform, id, name: '', config: start, revision: '', configured: false, state: 'disabled' };
}

export function botSchema(schema: PluginConfigSchema, bot: Bot): PluginConfigSchema {
  const fields = { ...schema.fields };
  if (bot.platform === 'onebot') {
    if (bot.config.mode !== 'forward') {
      delete fields.wsUrl;
      delete fields.handshakeTimeoutMs;
    }
    if (bot.config.mode !== 'reverse') {
      delete fields.reverseHost;
      delete fields.reversePort;
      delete fields.reversePath;
    }
  }
  for (const key of ['actionTimeoutMs', 'handshakeTimeoutMs', 'forwardThresholdChars', 'allowSelfMessage', 'preAckEmoji', 'pollTimeoutSec']) {
    if (fields[key]) fields[key] = { ...fields[key], advanced: true };
  }
  return { ...schema, fields };
}

export function updateConfig(base: Bot, changes: Bot['config']): Bot['config'] {
  const key = base.platform === 'onebot' ? 'accessToken' : 'botToken';
  if (base.config[key] === SECRET_KEEP_SENTINEL && !String(changes[key] ?? '').trim()) {
    return { ...changes, [key]: SECRET_KEEP_SENTINEL };
  }
  return changes;
}

export function validateBot(bot: Bot, schema: PluginConfigSchema): string | null {
  if (bot.id !== 'default' && !bot.name.trim()) return '请填写机器人名称。';
  if (bot.id !== 'default' && bot.name.trim().length > 48) return '机器人名称不能超过 48 个字符。';
  const { mode, wsUrl, botToken, enabled } = bot.config;
  if (bot.platform === 'onebot') {
    if (!bot.configured && mode === 'disabled') return '请选择正向或反向连接模式。';
    if (mode === 'forward' && !String(wsUrl ?? '').trim()) return '请填写正向 WS 地址。';
  } else if ((enabled || !bot.configured) && !String(botToken ?? '').trim()) return '请填写机器人令牌。';
  return validatePluginConfigDraft(schema, bot.config);
}

/** Pin writes to the version originally edited, not the latest status poll. */
export function payload({ platform, id, name, config, revision }: Bot) {
  return { platform, id, name: name.trim(), config, revision };
}
