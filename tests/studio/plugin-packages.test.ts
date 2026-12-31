import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginItem } from '../../web/src/types.ts';
import { canUpdate, changedFields, filterPlugins, pluginInfo, removalAction, type PluginModule } from '../../web/src/views/plugin-packages/packages.ts';
import { confirmPackage, confirmRemoval, inspectPackage, installedGitHub, previewRemoval, sourceError, suggestedRepo, type PackagePreview } from '../../web/src/views/plugin-packages/installation.ts';

function plugin(id: string, isCore: boolean, status: PluginItem['status'] = 'running'): PluginItem {
  return { id, name: id, file: isCore ? undefined : `${id}/index.ts`, isCore, status, enabled: status !== 'disabled', config: {} };
}

const services = [plugin('logging', true), plugin('auth', true), plugin('ext-maintenance', false), plugin('tool-ops', false, 'disabled')];
const qq = [plugin('adapter-onebot', true), plugin('ext-qq-actions', false), plugin('ext-qq-sense', false, 'failed')];

describe('Studio 插件包', () => {
  it('renders one switch per extension and isolates failed plugins from the normal card grid', async () => {
    // The web project owns JSX compilation; load the view through Vitest rather than NodeNext.
    const view = '../../web/src/views/PluginsView.tsx';
    const { PluginsView } = await import(view);
    const html = renderToStaticMarkup(createElement(PluginsView, {
      plugins: [...services, ...qq], modelsData: {}, onReload: vi.fn(), onOpenExt: vi.fn(), showToast: vi.fn(),
    }));
    expect(html.match(/data-plugin-id=/g)).toHaveLength(3);
    expect(html).toContain('核心服务');
    expect(html).toContain('配置 QQ 互动与群管');
    expect(html).toContain('重载 QQ 互动与群管');
    expect(html).toContain('置顶 备份与维护');
    expect(html).toContain('加载失败的插件（1）');
    expect(html).toContain('QQ 消息感知');
    expect(html).toContain('更多操作 QQ 消息感知');
    expect(html).toContain('安装插件');
    expect(html.match(/role="switch"/g)).toHaveLength(4);
    expect(html).toContain('启用 QQ 互动与群管');
    expect(html).toContain('启用 运维指令');
    expect(html).toContain('3 / 4 个扩展已启用');
    expect(html).not.toContain('启用 auth');
    expect(html).not.toMatch(/data-plugin-id="ext-qq-sense"|adapter-onebot|配置 QQ 增强|选择模块/);
  });

  it('filters by saved switch state, not service availability, and finds disabled native modules by label', () => {
    const stopped = plugin('ext-subagent', false, 'disabled');
    const waiting = { ...plugin('ext-workspace', false, 'disabled'), enabled: true };
    const plugins = [plugin('jobs', true, 'disabled'), waiting, stopped];
    expect(filterPlugins(plugins, 'disabled', '', new Set(), [])).toEqual([stopped]);
    expect(filterPlugins(plugins, 'all', '子代理', new Set(), [])).toEqual([stopped]);
    expect(filterPlugins(plugins, 'disabled', '工作区', new Set(), [])).toEqual([]);
    expect(filterPlugins(plugins, 'core', '', new Set(), [])).toEqual([plugins[0]]);
  });

  it('only offers in-place updates for managed directory packages', async () => {
    const managed = { ...plugin('demo', false), manifest: { id: 'demo', permissions: [], version: '1.0' } };
    expect(canUpdate(managed)).toBe(true);
    expect(canUpdate({ ...managed, isCore: true })).toBe(false);
    expect(canUpdate({ ...managed, file: 'demo.ts' })).toBe(false);
    expect(canUpdate({ ...managed, manifest: { ...managed.manifest, id: 'other' } })).toBe(false);
    expect(canUpdate(qq[1])).toBe(false);
    const view = '../../web/src/views/PluginsView.tsx';
    const { PluginsView } = await import(view);
    const html = renderToStaticMarkup(createElement(PluginsView, {
      plugins: [managed, ...qq], modelsData: {}, onReload: vi.fn(), onOpenExt: vi.fn(), showToast: vi.fn(),
    }));
    expect(html.match(/aria-label="更新 /g)).toHaveLength(1);
    expect(html).toContain('更新 demo');
  });

  it('retains independent package identities and pins without modifying the source list', () => {
    const standalone = plugin('foundation', false);
    const external = plugin('qq', false);
    const list = [...services, standalone, ...qq, external];
    const visible = filterPlugins(list, 'all', '', new Set(), ['qq', 'foundation']);
    expect(visible).toEqual([external, standalone, ...services.slice(2), ...qq.slice(1)]);
    expect(list).toEqual([...services, standalone, ...qq, external]);
    expect(pluginInfo(external).storage).toBeUndefined();
    expect(pluginInfo(plugin('ext-mcp-skills', false)).storage).toContain('mcp-servers.json');
    expect(pluginInfo(plugin('ext-subagent', false)).storage).toContain('plugin-data/ext-subagent/background-tasks.json');
    expect(pluginInfo(plugin('ext-cron', false)).storage?.[0]).toContain('memory.db');
  });

  it('returns only matching plugins and respects page, core and failure filters', () => {
    const owners = new Set(['ext-qq-actions']);
    expect(filterPlugins(qq, 'all', '互动', owners, [])).toEqual([qq[1]]);
    expect(filterPlugins(qq, 'core', 'ONEBOT', owners, [])).toEqual([qq[0]]);
    expect(filterPlugins(qq, 'failed', 'QQ', owners, [])).toEqual([qq[2]]);
    expect(filterPlugins(qq, 'hasPage', 'index.ts', owners, [])).toEqual([qq[1]]);
    expect(filterPlugins(qq, 'hasPage', 'sense', owners, [])).toEqual([]);
    expect(filterPlugins(qq, 'hasPage', '', new Set(), [])).toEqual([]);
  });

  it('does not treat a fresh or reverted draft as a reason to reload a module', () => {
    const schema = { title: '测试', fields: { names: { type: 'string[]', label: '名单' }, enabled: { type: 'boolean', label: '启用' } } } as const;
    const config = { names: ['one'], enabled: false };
    expect(changedFields(schema, config, structuredClone(config))).toEqual([]);
    expect(changedFields(schema, config, { ...config, names: [] })).toEqual(['names']);
    expect(changedFields(schema, config, { ...config, enabled: true })).toEqual(['enabled']);
    expect(changedFields(undefined, config, {})).toEqual([]);
  });
});

const github = { source: 'github', repo: 'author/repo', commit: 'A'.repeat(40) } as const;
function preview(): PackagePreview {
  return {
    token: 'single-use', sha256: 'a'.repeat(64), id: 'demo', author: 'author', version: '2.0', description: '示例',
    source: `github:${github.repo}@${github.commit.toLowerCase()}`, permissions: ['files:read', 'network'],
    files: 3, bytes: 1024, enabled: false, update: false, hasConfig: true, expiresAt: Date.now() + 60_000,
  };
}

describe('Studio 插件预审与确认', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['reinstall', 'change-source'] as const)('pins %s to the selected installed package on the server and client', async operation => {
    expect(installedGitHub(preview().source)).toEqual({ repo: github.repo, commit: github.commit.toLowerCase() });
    expect(installedGitHub('github:owner/repo@main')).toBeUndefined();
    expect(installedGitHub(`github:https://fake.org/a/b@${github.commit}`)).toBeUndefined();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...preview(), update: true }))
      .mockResolvedValueOnce(Response.json({ ...preview(), update: true, id: 'different' }));
    vi.stubGlobal('fetch', fetch);
    await expect(inspectPackage(github, undefined, operation)).rejects.toThrow('请选择');
    await expect(inspectPackage(github, 'demo', operation)).resolves.toMatchObject({ update: true });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ ...github, targetId: 'demo', operation });
    await expect(inspectPackage(github, 'demo', operation)).rejects.toThrow('更新目标不符');
  });

  it('requires separate consent before the installed code may reuse previously saved settings', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...preview(), reuseConfig: true }))
      .mockResolvedValueOnce(Response.json({ ok: true, id: 'demo', enabled: false }));
    vi.stubGlobal('fetch', fetch);
    const review = await inspectPackage(github);
    await expect(confirmPackage(review, true)).rejects.toThrow('密钥');
    expect(fetch).toHaveBeenCalledTimes(1);
    await confirmPackage(review, true, true);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      token: review.token, permissions: review.permissions, sha256: review.sha256, trustInProcess: true, reuseConfig: true,
    });
  });

  it('requires the selected installed id and never trusts a manifest URL as a download target', async () => {
    expect(suggestedRepo('https://github.com/author/repo.git')).toBe('author/repo');
    expect(suggestedRepo('https://github.com.fake/author/repo')).toBe('');
    expect(suggestedRepo('owner/repo?token=private')).toBe('');
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(preview()))
      .mockResolvedValueOnce(Response.json({ ...preview(), id: 'other', update: true }))
      .mockResolvedValueOnce(Response.json({ ...preview(), update: true }));
    vi.stubGlobal('fetch', fetch);
    await expect(inspectPackage(github, 'demo')).rejects.toThrow('更新目标不符');
    await expect(inspectPackage(github, 'demo')).rejects.toThrow('更新目标不符');
    await expect(inspectPackage(github, 'demo')).resolves.toMatchObject({ update: true, id: 'demo' });
    expect(fetch.mock.calls.every(([path]) => path === '/api/plugins/inspect')).toBe(true);
  });

  it('requires a pinned repository or a nonempty ZIP up to 8 MiB before making any request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(inspectPackage({ ...github, commit: 'main' })).rejects.toThrow('40 位');
    await expect(inspectPackage({ ...github, repo: 'https://example.org/user/repo' })).rejects.toThrow('owner/repo');
    await expect(inspectPackage({ source: 'zip', file: null })).rejects.toThrow('8 MiB');
    const file = new File([new Uint8Array(8 * 1024 * 1024)], 'demo.zip');
    expect(sourceError({ source: 'zip', file })).toBe('');
    await expect(inspectPackage({ source: 'zip', file: new File([file, 'a'], 'large.zip') })).rejects.toThrow('8 MiB');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends ZIP bytes only for inspection, and never automatically enables or reloads the new package', async () => {
    vi.stubGlobal('FileReader', class {
      result = 'data:application/zip;base64,UEs=';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...preview(), source: 'zip' }))
      .mockResolvedValueOnce(Response.json({ ok: true, id: 'demo', enabled: false }));
    vi.stubGlobal('fetch', fetch);
    const result = await inspectPackage({ source: 'zip', file: new File(['PK'], 'demo.zip') });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ source: 'zip', base64: 'UEs=' });
    await confirmPackage(result, true);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/plugins/inspect', '/api/plugins/install']);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty('base64');
  });

  it('never installs on inspect, refuses expired or untrusted previews, and confirms exactly the reviewed permissions', async () => {
    const review = preview();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(review))
      .mockResolvedValueOnce(Response.json({ ok: true, id: review.id, enabled: false }));
    vi.stubGlobal('fetch', fetch);
    const result = await inspectPackage(github);
    expect(fetch).toHaveBeenCalledWith('/api/plugins/inspect', expect.objectContaining({ method: 'POST', body: JSON.stringify(github) }));
    await expect(confirmPackage(result, false)).rejects.toThrow('信任');
    await expect(confirmPackage({ ...result, expiresAt: Date.now() }, true)).rejects.toThrow('重新预审');
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(confirmPackage(result, true)).resolves.toMatchObject({ enabled: false });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe('/api/plugins/install');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      token: review.token, sha256: review.sha256, permissions: review.permissions, trustInProcess: true,
    });
  });

  it('rejects incomplete or mismatched previews before offering confirmation', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const override of [{ permissions: null }, { sha256: 'bad' }, { enabled: true }, { source: 'zip' }, { expiresAt: 0 }, { token: '' }, { reuseConfig: 'yes' }, { reuseConfig: true, update: true }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...preview(), ...override }));
      await expect(inspectPackage(github)).rejects.toThrow('预审结果');
    }
    expect(fetch.mock.calls.every(([path]) => path === '/api/plugins/inspect')).toBe(true);
  });
});

describe('Studio 插件卸载与清理', () => {
  afterEach(() => vi.unstubAllGlobals());
  const managed: PluginModule = { ...plugin('demo', false, 'failed'), lifecycle: { kind: 'package', canClearData: true } };
  const source: PluginModule = { ...plugin('native', false), lifecycle: { kind: 'source', canClearData: false } };
  const options = { deleteConfig: false, deleteData: false, deleteSnapshots: false };
  const planned = () => ({ id: managed.id, action: 'uninstall', token: 'single-use', expiresAt: Date.now() + 60_000,
    enabled: true, canClearData: true, dataPaths: ['data/plugin-data/demo/'] });

  it('allows failed managed packages to be repaired, not core, source, or unclassified extensions to be removed', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(canUpdate(managed)).toBe(true);
    expect(removalAction(managed)).toBe('uninstall');
    expect(removalAction(source)).toBe('reset');
    expect(canUpdate({ ...source, manifest: { id: source.id, permissions: [] } })).toBe(false);
    for (const target of [{ ...managed, isCore: true }, { ...managed, file: 'demo.ts' }, { ...managed, lifecycle: undefined }]) {
      expect(removalAction(target)).toBeUndefined();
      await expect(previewRemoval(target)).rejects.toThrow('不支持');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks the plan before submission, and keeps config, data and snapshots unless explicitly selected', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(planned()))
      .mockResolvedValueOnce(Response.json({ ok: true, id: managed.id, action: 'uninstall' }));
    vi.stubGlobal('fetch', fetch);
    const plan = await previewRemoval(managed);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/api/plugins/demo/removal-preview');
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', body: '{}' });
    await expect(confirmRemoval({ ...plan, expiresAt: Date.now() }, options)).rejects.toThrow('过期');
    await confirmRemoval(plan, options);
    expect(fetch.mock.calls[1][0]).toBe('/api/plugins/demo/uninstall');
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ action: 'uninstall', token: plan.token, confirmId: managed.id, ...options });
  });

  it('refuses stale targets and fails closed on protected data and empty resets', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const patch of [{ id: 'other' }, { enabled: false }, { action: 'reset' }, { expiresAt: 0 }, { dataPaths: null }, { token: '' }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...planned(), ...patch }));
      await expect(previewRemoval(managed)).rejects.toThrow('范围已变化');
    }
    const reset = { ...planned(), id: source.id, action: 'reset', dataPaths: [] };
    fetch.mockResolvedValueOnce(Response.json(reset));
    await expect(previewRemoval(source)).rejects.toThrow('范围已变化');
    fetch.mockResolvedValueOnce(Response.json({ ...reset, canClearData: false }));
    const plan = await previewRemoval(source);
    await expect(confirmRemoval(plan, options)).rejects.toThrow('至少选择');
    await expect(confirmRemoval(plan, { ...options, deleteData: true })).rejects.toThrow('受保护');
    expect(fetch.mock.calls.every(([url]) => url.endsWith('/removal-preview'))).toBe(true);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, id: source.id, action: 'uninstall' }));
    await expect(confirmRemoval(plan, { ...options, deleteConfig: true })).rejects.toThrow('核对');
  });
});
