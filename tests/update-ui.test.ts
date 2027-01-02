import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateStatus } from '../src/shared/update.ts';
import { requestUpdateStatus, releasePage, updateOptions } from '../web/src/lib/updates.ts';
import { canSnapshot, canUpdate, removalAction, type PluginModule } from '../web/src/views/plugin-packages/packages.ts';

const status: UpdateStatus = {
  phase: 'available', channel: 'beta', mode: 'notify', compatibility: 'unknown', checkedAt: 1_800_000_000_000,
  current: { version: '2.6.0', revision: 'a'.repeat(40), channel: 'stable', distribution: 'source', ledgerSchema: 10, pluginContract: 3 },
  target: { id: 'c'.repeat(64), version: '2.7.0-beta.1', channel: 'beta', revision: 'b'.repeat(40), notes: '<img src=x>', url: 'javascript:alert(1)' },
  hostManaged: true, autoAllowed: false, canPrepare: true, canApply: false,
};
const hook = vi.hoisted(() => vi.fn());
vi.mock('../web/src/lib/use-updates.ts', () => ({ useUpdates: hook }));
// Vitest compiles JSX in the web project, separately from the NodeNext test project.
const ui = '../web/src/components/StudioUpdates.tsx';

async function renderEntries(data: UpdateStatus, enabled = true, denied = false) {
  const { StudioUpdates, UpdateCard, UpdateNotice, VersionButton } = await import(ui);
  hook.mockReturnValue({ status: denied ? undefined : data, denied, remind: !denied && updateOptions(data).remind });
  return renderToStaticMarkup(createElement(StudioUpdates, { enabled }, createElement(UpdateCard),
    createElement(UpdateNotice), createElement(VersionButton, { version: 'fallback', compact: false, safeMode: false })));
}

async function renderDetails(patch: Partial<UpdateStatus>) {
  const { UpdateDetails } = await import(ui);
  return renderToStaticMarkup(createElement(UpdateDetails, { status: { ...status, ...patch }, run: vi.fn() }));
}

describe('Studio 版本与更新', () => {
  afterEach(() => { vi.unstubAllGlobals(); hook.mockReset(); });

  it('三个入口共用检查结果；延后只隐藏提醒，不移除详情入口', async () => {
    const html = await renderEntries({ ...status, mode: 'manual' });
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(3);
    expect(html).toContain('更新提醒：发现新版本 v2.7.0-beta.1 · bbbbbbbb');
    expect(html).toContain('v2.6.0 · aaaaaaaa');
    expect(html).toContain('检查更新');
    expect(html).not.toContain('fallback');
    const later = await renderEntries({ ...status, snoozedUntil: Date.now() + 60_000 });
    expect(later.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
    expect(later).not.toContain('有新版本');
    expect(updateOptions({ ...status, snoozedUntil: 101 }, 101).remind).toBe(true);
    expect(updateOptions({ ...status, target: undefined }).remind).toBe(false);
  });

  it('匿名模式不挂载更新读写；拒绝访问后不显示目标和操作', async () => {
    expect(await renderEntries(status, false)).not.toMatch(/更新|bbbbbbbb|查看详情/);
    expect(hook).not.toHaveBeenCalled();
    const denied = await renderEntries(status, true, true);
    expect(denied).toContain('无权管理更新');
    expect(denied).not.toMatch(/bbbbbbbb|查看详情|检查更新|更新提醒|aria-haspopup/);
  });

  it.each([['docker', '切换容器'], ['source', '独立目录检出'], ['archive', '完整发行包'], ['unknown', '联系部署管理员']] as const)(
    '无宿主时只给出 %s 的外部操作指引，不把远程文本变成可执行内容', async (distribution, hint) => {
      const html = await renderDetails({ current: { ...status.current, distribution, revision: null }, hostManaged: false, autoAllowed: true, canApply: true });
      expect(html).toContain(hint);
      expect(html).toContain('提交未知');
      expect(html).toContain('检查更新');
      expect(html).toContain('https://github.com/wzken/kenshio/releases');
      expect(html).toContain('&lt;img src=x&gt;');
      expect(html).not.toMatch(/javascript:|<img|准备更新|安装更新|value="auto"/);
    });

  it('只接受官方仓库的发布页或固定提交链接', () => {
    const url = 'https://github.com/wzken/kenshio/releases/tag/v2.7.0';
    expect(releasePage(url)).toBe(url);
    expect(releasePage(`${url}/../../evil`)).toBe(releasePage());
    expect(releasePage(url.replace('github.com', 'github.com@other.invalid'))).toBe(releasePage());
  });

  it('只在宿主允许时提供自动方式，准备与确认安装严格区分', async () => {
    const html = await renderDetails({});
    expect(html.match(/<select/g)).toHaveLength(2);
    expect(html).toMatch(/更新渠道.*更新方式.*稍后提醒.*准备更新/s);
    expect(html).not.toMatch(/安装更新|value="auto"/);
    expect(await renderDetails({ autoAllowed: true })).not.toContain('value="auto"');
    const ready = { ...status, channel: 'stable', target: { ...status.target!, channel: 'stable', version: '2.7.0' },
      phase: 'ready', compatibility: 'compatible', canApply: true, autoAllowed: true, window: '03:00–04:00' } as const;
    const managed = await renderDetails(ready);
    expect(managed).toContain('安装更新');
    expect(managed).toContain('value="auto"');
    expect(managed).toContain('03:00–04:00');
    expect(managed).not.toContain('确认更新并重启');
    for (const patch of [{ hostManaged: false }, { canApply: false }, { compatibility: 'unknown' }, { target: undefined }, { phase: 'waiting' }] as const) {
      expect(updateOptions({ ...ready, ...patch }).apply).toBe(false);
    }
    const blocked = await renderDetails({ phase: 'blocked', compatibility: 'incompatible', reason: '账本格式不一致' });
    expect(blocked).toContain('账本格式不一致');
    expect(blocked).not.toMatch(/准备更新|安装更新/);
  });

  it.each([['checking', '正在检查更新'], ['preparing', '正在准备更新'], ['waiting', '等待服务空闲'], ['applying', '正在更新并重启'],
    ['verified', '重启后验证通过'], ['rolled-back', '已回退到原版本']] as const)('展示服务端的 %s，不把进度误作完成', async (phase, label) => {
    const state = { ...status, phase };
    const html = await renderDetails(state);
    expect(html).toContain(label);
    expect(html).not.toMatch(/安装更新|稍后提醒/);
    expect(updateOptions(state).remind).toBe(false);
    if (phase !== 'verified') expect(html).not.toContain('重启后验证通过');
  });

  it('区分 GET 本地状态与 POST 更新操作；不将服务重启时的非 JSON 响应当成成功', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(new Response('<html>Starting…</html>')).mockResolvedValueOnce(Response.json({ ...status, hostManaged: 'yes' }));
    vi.stubGlobal('fetch', fetch);
    expect(await requestUpdateStatus()).toEqual(status);
    expect(fetch).toHaveBeenCalledWith('/api/updates', expect.objectContaining({ method: 'GET' }));
    const action = { action: 'prepare', targetId: status.target!.id } as const;
    await requestUpdateStatus(action);
    expect(fetch).toHaveBeenCalledWith('/api/updates', expect.objectContaining({ method: 'POST', body: JSON.stringify(action) }));
    await expect(requestUpdateStatus()).rejects.toThrow('更新状态不完整');
    await expect(requestUpdateStatus()).rejects.toThrow('更新状态不完整');
  });

  it('官方随附扩展展示同名冲突，保留启停、配置和热重载，不单独更新、删除或回滚', async () => {
    const plugin: PluginModule = { id: 'ext-cron', name: 'ext-cron', file: 'ext-cron/index.ts', isCore: false, enabled: true,
      config: {}, status: 'running', error: '同名文件未加载', lifecycle: { kind: 'bundled', canClearData: false }, manifest: { id: 'ext-cron', permissions: [] } };
    expect(canUpdate(plugin)).toBe(false);
    expect(removalAction(plugin)).toBeUndefined();
    expect(canSnapshot(plugin)).toBe(false);
    const view = '../web/src/views/PluginsView.tsx';
    const { PluginsView } = await import(view);
    const html = renderToStaticMarkup(createElement(PluginsView, { plugins: [plugin], modelsData: {}, onReload: vi.fn(), onOpenExt: vi.fn(), showToast: vi.fn() }));
    expect(html).toMatch(/官方 · 随版本更新.*启用 未来任务.*同名文件未加载.*重载 未来任务.*配置 未来任务/s);
    expect(html).not.toContain('更新 ext-cron');
  });
});
