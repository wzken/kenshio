import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SECRET_KEEP_SENTINEL } from '../../web/src/lib/config-validation.ts';
import type { PluginConfigSchema } from '../../web/src/types.ts';
import {
  botKey, botSchema, newBot, payload, resolveEditor, updateConfig, validateBot, type Bot,
} from '../../web/src/views/bots/model.ts';

const qq: Bot = {
  platform: 'onebot', id: 'default', name: 'QQ', state: 'disabled', configured: false,
  revision: 'r1', config: { mode: 'disabled', wsUrl: 'ws://old', accessToken: SECRET_KEEP_SENTINEL },
};
const telegram: Bot = {
  platform: 'telegram', id: 'default', name: 'Telegram', state: 'disabled', configured: false,
  revision: 'r2', config: { enabled: false },
};
const schema: PluginConfigSchema = { title: 'QQ', fields: {
  wsUrl: { type: 'string', label: '地址' }, reversePort: { type: 'number', label: '端口' },
  handshakeTimeoutMs: { type: 'number', label: '握手超时' }, reverseHost: { type: 'string', label: '主机' },
  reversePath: { type: 'string', label: '路径' }, accessToken: { type: 'string', label: 'Access Token', secret: true },
} };

describe('机器人分屏管理', () => {
  it('opens the first form immediately, reuses the legacy default revision and keeps disabled configured bots listed', () => {
    const empty = resolveEditor([qq, telegram], '');
    expect(empty.instances).toHaveLength(0);
    expect(empty.adding).toBe(true);
    expect(empty.bot).toMatchObject({ id: 'default', revision: 'r1', config: { mode: 'forward', wsUrl: 'ws://old' } });
    const saved = { ...qq, configured: true };
    expect(resolveEditor([saved, telegram], '')).toMatchObject({ adding: false, bot: saved, instances: [saved] });
    expect(newBot([saved, telegram], 'telegram')).toMatchObject({ id: 'default', revision: 'r2' });
  });

  it('gives repeated same-platform additions independent ids without inheriting another account’s credentials', () => {
    const saved = { ...qq, configured: true };
    const first = newBot([saved], 'onebot');
    const second = newBot([saved, first], 'onebot');
    expect(first.id).toMatch(/^[a-z][a-z0-9_]{0,23}$/);
    expect(second.id).not.toEqual(first.id);
    expect(first.config).toEqual({ mode: 'forward' });
    expect(validateBot(first, schema)).toContain('名称');
    expect(validateBot({ ...first, name: 'a' }, schema)).toContain('地址');
    expect(payload({ ...first, name: ' 新账号 ' })).toEqual({ platform: 'onebot', id: first.id, name: '新账号', revision: '', config: first.config });
    expect(() => newBot([telegram], 'onebot')).toThrow('不可用');
  });

  it('refreshes status without rebasing unsaved changes or silently switching after deletion', () => {
    const base = { ...telegram, configured: true };
    const draft = { ...base, config: { enabled: true, botToken: 'draft' } };
    const current = { ...base, state: 'polling', revision: 'changed' };
    const next = resolveEditor([qq, current], botKey(base), undefined, { base, draft });
    expect(next.live?.state).toBe('polling');
    expect(next.stale).toBe(true);
    expect(next.bot).toBe(draft);
    expect(payload(draft).revision).toBe('r2');
    const removed = resolveEditor([qq], '', undefined, { base, draft });
    expect(removed).toMatchObject({ bot: draft, stale: true, adding: false });
    expect(removed.live).toBeUndefined();
  });

  it('filters only the schema copy and retains hidden connection settings', () => {
    const forward = botSchema(schema, { ...qq, config: { mode: 'forward' } });
    const reverse = botSchema(schema, { ...qq, config: { mode: 'reverse' } });
    expect(Object.keys(forward.fields)).toEqual(['wsUrl', 'handshakeTimeoutMs', 'accessToken']);
    expect(Object.keys(reverse.fields)).toEqual(['reversePort', 'reverseHost', 'reversePath', 'accessToken']);
    expect(Object.keys(botSchema(schema, qq).fields)).toEqual(['accessToken']);
    expect(schema.fields.handshakeTimeoutMs.advanced).toBeUndefined();
    expect(qq.config.wsUrl).toBe('ws://old');
  });

  it('allows stopping a saved default without credentials, but not enabling an empty connection', () => {
    const saved = { ...telegram, configured: true };
    expect(validateBot(saved, schema)).toBeNull();
    expect(validateBot({ ...saved, config: { enabled: true } }, schema)).toContain('机器人令牌');
    expect(validateBot({ ...saved, config: { enabled: true, botToken: SECRET_KEEP_SENTINEL } }, schema)).toBeNull();
    expect(validateBot({ ...qq, configured: true, config: { mode: 'disabled' } }, schema)).toBeNull();
    expect(validateBot({ ...qq, configured: true, config: { mode: 'forward' } }, schema)).toContain('地址');
  });

  it('pins the new instance id during status refresh and does not show another account’s runtime identity', () => {
    const primary = { ...telegram, configured: true, botUsername: 'existing' };
    const creation = newBot([primary], 'telegram');
    const draft = { ...creation, name: '新账号' };
    const next = resolveEditor([primary], botKey(primary), creation, { draft, base: creation });
    expect(next).toMatchObject({ adding: true, live: undefined, stale: false, bot: draft });
    expect(next.bot?.id).toBe(creation.id);
    expect(next.bot?.config).toEqual({ enabled: true });
    expect(resolveEditor([primary], botKey(primary)).live).toBe(primary);
  });

  it('restores the instance-local keep sentinel on clearing a replacement token', () => {
    for (const [base, key] of [[qq, 'accessToken'], [telegram, 'botToken']] as const) {
      const saved = { ...base, config: { [key]: SECRET_KEEP_SENTINEL } };
      expect(updateConfig(saved, { [key]: '' })[key]).toBe(SECRET_KEEP_SENTINEL);
      expect(updateConfig(saved, { [key]: 'new' })[key]).toBe('new');
      expect(updateConfig({ ...base, config: {} }, { [key]: '' })[key]).toBe('');
    }
  });

  it('renders default controls, supplementary controls, platform picker and inline feedback separately', async () => {
    const path = '../../web/src/views/bots/BotEditor.tsx';
    const { BotEditor } = await import(path);
    const render = (bot: Bot, adding: boolean) => renderToStaticMarkup(createElement(BotEditor, {
      bot, live: bot, schema, adding, dirty: true, stale: false, busy: null, error: '连接失败', success: '',
      onChange: vi.fn(), onReset: vi.fn(), onAction: vi.fn(), onPlatform: vi.fn(), onInvalidJson: vi.fn(),
    }));
    const primary = render(qq, false);
    expect(primary).not.toContain('移除');
    expect(primary).not.toContain('机器人名称');
    expect(primary).not.toContain(SECRET_KEEP_SENTINEL);
    expect(primary).toContain('已设置（留空表示保持不变）');
    const extra = render({ ...telegram, id: 'service' }, false);
    expect(extra).toContain('机器人名称');
    expect(extra).toContain('移除');
    expect(extra).toContain('测试连通性');
    expect(extra).toContain('连接失败');
    expect(render(qq, true)).toContain('选择平台');
  });
});
