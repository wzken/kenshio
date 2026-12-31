import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canSetChatPrimary, filterModels, joinCandidates, selectCandidates } from '../../web/src/views/models/providerWorkflow.ts';
import type { ProviderModelView, ProviderView } from '../../web/src/views/models/types.ts';

const candidate = (model: string, configured = false): ProviderModelView => ({
  uid: `cloud/${model}`, id: `cloud/${model}`, model, sourceId: 'cloud', configured, manual: false,
  capabilities: { vision: true, reasoning: false, tools: false, embedding: false, jsonMode: false }, quirks: {},
});
const provider = (model: string): ProviderView => ({
  ...candidate(model, true), enabled: true, effectiveEnabled: true, sourceEnabled: true, protocol: 'openai',
  baseUrl: 'https://example.test', orphan: false, roleRefs: [], capabilitySource: 'override',
  effectiveCapabilities: { ...candidate(model).capabilities, vision: false, tools: true },
});
const noop = () => {};

afterEach(() => { vi.restoreAllMocks(); });

describe('模型提供商工作流', () => {
  it('按名称和能力交集选择，仅切换筛选内可加入项，并使用已配置模型的有效能力', () => {
    const items = [candidate('vendor/Alpha'), candidate('alpha-old', true), candidate('beta')];
    const filtered = filterModels(items, ' ALPHA ', 'vision');
    expect(filtered).toEqual(items.slice(0, 2));
    const selected = selectCandidates(new Set(['cloud/beta']), filtered, true);
    expect([...selected]).toEqual(['cloud/beta', 'cloud/vendor/Alpha']);
    expect([...selectCandidates(selected, filtered, false)]).toEqual(['cloud/beta']);
    expect(filterModels([provider('a')], '', 'vision')).toEqual([]);
    expect(filterModels([provider('a')], '', 'tools')).toHaveLength(1);
  });

  it('批量跳过已存在、重复、跨来源条目；区分并发冲突与可重试失败', async () => {
    const models = [candidate('old', true), candidate('local'), candidate('race'), candidate('bad'),
      candidate('good'), candidate('good'), { ...candidate('invalid'), sourceId: 'other' }];
    const create = vi.fn(async (model: ProviderModelView) => {
      if (model.model === 'race') throw Object.assign(new Error(), { status: 409 });
      if (model.model === 'bad') throw new Error('offline');
    });
    const progress = vi.fn();
    const results = await joinCandidates(models, 'cloud', new Set(['cloud/local']), create, () => true, progress);
    expect(create.mock.calls.map(([model]) => model.model)).toEqual(['race', 'bad', 'good']);
    expect([...results.values()]).toEqual(['existing', 'existing', 'existing', 'failed', 'added', 'failed']);
    expect(progress).toHaveBeenLastCalledWith(6);
    const retry = vi.fn(async () => {});
    await joinCandidates(models.filter(model => results.get(model.uid) === 'failed'), 'cloud', new Set(), retry, () => true, noop);
    expect(retry).toHaveBeenCalledExactlyOnceWith(models[3]);
  });

  it('旧页面失效时不再提交后续条目', async () => {
    let active = true;
    const create = vi.fn(async () => { active = false; });
    await joinCandidates([candidate('one'), candidate('two')], 'cloud', new Set(), create, () => active, noop);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('只允许有效启用的聊天模型设为主模型', () => {
    const model = provider('test');
    expect(canSetChatPrimary(model)).toBe(true);
    for (const patch of [{ enabled: false }, { sourceEnabled: false }, { effectiveEnabled: false },
      { orphan: true }, { protocol: 'builtin' }, { effectiveCapabilities: { ...model.effectiveCapabilities, decision: true } },
      { effectiveCapabilities: { ...model.effectiveCapabilities, embedding: true } }]) {
      expect(canSetChatPrimary({ ...model, ...patch })).toBe(false);
    }
  });

  it('仅新增不覆盖；主模型只提交新旧 UID，拒绝冲突且不回退整表写入', async () => {
    const utilsPath = '../../web/src/lib/utils.ts';
    const apiPath = '../../web/src/views/models/api.ts';
    const utils = await import(utilsPath);
    const { addManualModel, setChatPrimary } = await import(apiPath);
    const api = vi.spyOn(utils, 'api').mockResolvedValueOnce({ provider: provider('new') })
      .mockResolvedValueOnce({ roles: { chat: { primary: 'cloud/new' } }, embedProfiles: {}, warnings: [] })
      .mockRejectedValueOnce(Object.assign(new Error(), { status: 409 }));
    const model = candidate('new');
    await addManualModel('cloud', model.model, { ...model, contextWindow: 2048 }, true);
    expect(api).toHaveBeenCalledWith('POST', '/api/models/providers', {
      sourceId: 'cloud', modelId: 'new', createOnly: true,
      entry: { capabilities: model.capabilities, quirks: {}, contextWindow: 2048, defaultParams: undefined },
    });
    await setChatPrimary(model.uid, null);
    expect(api).toHaveBeenCalledWith('PATCH', '/api/models/roles/chat', { primary: model.uid, expectedPrimary: null });
    await expect(setChatPrimary(model.uid, 'cloud/old')).rejects.toMatchObject({ status: 409 });
    expect(api).toHaveBeenLastCalledWith('PATCH', '/api/models/roles/chat', { primary: model.uid, expectedPrimary: 'cloud/old' });
    expect(api).toHaveBeenCalledTimes(3);
  });

  it('页面展示保存并探测、候选失败重试、当前主模型与行内操作', async () => {
    const configPath = '../../web/src/views/models/ProviderConfigPanel.tsx';
    const panelPath = '../../web/src/views/models/ProviderModelsPanel.tsx';
    const { ProviderConfigPanel } = await import(configPath);
    const { ProviderModelsPanel } = await import(panelPath);
    const config = renderToStaticMarkup(createElement(ProviderConfigPanel, {
      draft: { originId: '', id: 'cloud', protocol: 'openai', baseUrl: '', label: '', enabled: true,
        headersText: '', apiKey: '', clearApiKey: false, keyAlreadySet: false, isNew: true },
      dirty: true, saving: false, probing: false, deleting: false, onChange: noop, onSave: noop,
      onProbe: noop, onDelete: noop, onDiscard: noop,
    }));
    expect(config).toContain('保存并探测');
    const html = renderToStaticMarkup(createElement(ProviderModelsPanel, {
      source: { id: 'cloud', enabled: true, baseUrl: '', protocol: 'openai', apiKey: '', modelCount: 2 },
      draftDirty: false, providers: [provider('current'), provider('other')], candidates: [candidate('bad'), candidate('current')],
      candidatesLoading: false, candidateError: '', testingUid: null, togglingUid: null, joining: null,
      joinResults: new Map([['cloud/bad', 'failed' as const]]), primaryUid: 'cloud/current', settingPrimary: null,
      deletingUid: null, onSetPrimary: noop, onPreview: noop, onAddManual: noop, onQuickAddCandidate: noop,
      onAddCandidates: noop, onOpenCandidate: noop, onEdit: noop, onDelete: noop, onToggle: noop, onTest: noop, onCloseCandidates: noop,
    }));
    for (const label of ['全选筛选结果', '已存在', '加入所选', '重试全部失败项', '主聊天模型', '测试模型 cloud/current', '停用模型 cloud/current']) {
      expect(html).toContain(label);
    }
    expect(html.match(/设为主聊天模型/g)).toHaveLength(1);
  });
});
