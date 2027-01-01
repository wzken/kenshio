import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { dirtyModuleIds, mergeResults, saveDrafts } from '../../web/src/views/config-drafts.ts';

describe('Studio configuration drafts', () => {
  it('saves across sections in order, keeping every failed module and independent restart warning', async () => {
    const ids = dirtyModuleIds({ pipeline: true, approval: false, governance: true, 'session-rules': true,
      webui: true, 'system-settings': true, 'ext-sandbox': true });
    const calls: string[] = [];
    const batch = await saveDrafts(ids, async id => {
      calls.push(id);
      if (id === 'pipeline') throw new Error('无法激活');
      if (id === 'session-rules') throw new Error('目标为空');
      if (id === 'webui') return { requiresRestart: true, warning: '刷新失败' };
      return {};
    });
    expect(calls).toEqual(['pipeline', 'governance', 'session-rules', 'webui', 'system-settings', 'ext-sandbox']);
    expect(batch.filter(item => item.failure)).toEqual([
      { id: 'pipeline', failure: '无法激活' }, { id: 'session-rules', failure: '目标为空' },
    ]);
    const byId = mergeResults({}, batch);
    expect(byId.webui).toMatchObject({ requiresRestart: true, warning: '刷新失败' });
    const retry = mergeResults(byId, [{ id: 'webui', failure: '网络错误' }, { id: 'pipeline' }]);
    expect(retry.pipeline.failure).toBeUndefined();
    expect(retry['session-rules'].failure).toBe('目标为空');
    expect(retry.webui).toMatchObject({ requiresRestart: true, failure: '网络错误' });
    expect(mergeResults(retry, [{ id: 'webui', requiresRestart: false }]).webui)
      .toEqual({ id: 'webui', requiresRestart: false });
  });

  it('keeps invalid JSON across filtering and remounts, including a completely empty textarea', async () => {
    const path = '../../web/src/components/ui/schema-form.tsx';
    const { SchemaForm } = await import(path);
    const onChange = vi.fn();
    const render = (filterTerm: string, invalidJsonDrafts: Record<string, string>) => renderToStaticMarkup(createElement(SchemaForm, {
      schema: { title: '模块', fields: { options: { type: 'json', label: '选项' }, other: { type: 'string', label: '其他' } } },
      value: { options: { saved: 1 } }, invalidJsonDrafts, filterTerm, onChange, modelsData: {},
    }));
    expect(render('其他', { options: '{bad' })).toContain('data-config-dirty="true"');
    expect(render('', { options: '{bad' })).toContain('{bad</textarea>');
    expect(render('', { options: '' })).toContain('aria-invalid="true"');
    expect(render('', {})).not.toContain('data-config-dirty="true"');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows identity switches only for pipeline and protects the raw draft while it is invalid', async () => {
    const path = '../../web/src/components/ui/schema-form.tsx';
    const { SchemaForm } = await import(path);
    const render = (segment4?: unknown, invalidJsonDrafts = {}, moduleId = 'pipeline') => renderToStaticMarkup(createElement(SchemaForm, {
      moduleId, schema: { title: '模块', fields: { segment4: { type: 'json', label: '发给聊天模型的信息', default: {} } } },
      value: { segment4 }, invalidJsonDrafts, onChange: vi.fn(), modelsData: {},
    }));
    const defaults = render();
    expect(defaults.match(/aria-checked="true"/g)).toHaveLength(3);
    expect(defaults).toContain('aria-label="发言者昵称与 UID"');
    expect(defaults).toContain('aria-label="群名与群号"');
    const stored = { identifier: false, groupNameDisplay: false, promptPrefix: '原前缀：{{prompt}}' };
    const customized = render(stored);
    expect(customized.match(/aria-checked="false"/g)).toHaveLength(2);
    expect(customized).toContain(stored.promptPrefix);
    const draft = render(stored, { segment4: '{bad' });
    expect(draft).toContain('<details open');
    expect(draft).toContain('{bad</textarea>');
    const switches = draft.match(/<[^>]*role="switch"[^>]*>/g) ?? [];
    expect(switches).toHaveLength(3);
    for (const tag of switches) expect(tag).toMatch(/\s(?:disabled=""|aria-disabled="true"|data-disabled="")/);
    expect(render(stored, {}, 'ext-sample')).not.toContain('role="switch"');
  });
});
