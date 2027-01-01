import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PortraitSnapshot } from '../../src/shared/portrait-fields.ts';
import { checkSnapshot, editableField, fieldLabel, submitEvolution, type EvolutionAction } from '../../web/src/views/cognitive/evolution.ts';

const panel = '../../web/src/views/cognitive/EvolutionPanel.tsx';
const editor = '../../web/src/views/cognitive/ProfileEditor.tsx';
const snapshot: PortraitSnapshot = {
  scopeKey: 'qq:group:12', uid: '7', version: 'b'.repeat(64),
  fields: { name: { value: '花花', updatedAt: 100, source: 'manual' } },
  locked: ['rules'], protectedFields: ['name'], suggestionsEnabled: true,
  suggestions: [{ id: 'suggestion-1', field: 'summary', confidence: 0.9, value: '喜欢徒步', source: 'self', createdAt: 12,
    claimIds: ['fact-1'], evidence: [{ id: 'utterance-1', seq: 1, content: '我在周末经常徒步', createdAt: 10 }] }],
  history: [{ id: 'history-1', field: 'summary', before: '夏天出游', after: '秋天出游', source: 'suggestion', at: 15 }],
};

describe('画像演化面板', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('校验完整对象与嵌套记录；不接受其他群、其他成员或缺失锁定信息', () => {
    expect(checkSnapshot(snapshot, snapshot.scopeKey, snapshot.uid)).toBe(snapshot);
    for (const other of [{ uid: '007' }, { uid: undefined }, { scopeKey: 'qq:private:12' }, { protectedFields: undefined },
      { history: [{ ...snapshot.history[0], source: 'unknown' }] }, { suggestions: [{ ...snapshot.suggestions[0], evidence: null }] },
      { suggestions: [{ ...snapshot.suggestions[0], confidence: 101 }] }]) {
      expect(() => checkSnapshot({ ...snapshot, ...other } as PortraitSnapshot, snapshot.scopeKey, snapshot.uid)).toThrow('画像范围');
    }
  });

  it('个人与群用不同标签，锁定和冲突字段不能被编辑、清空或批量恢复', async () => {
    const { profileDiff } = await import(editor);
    expect(fieldLabel('name', false)).toBe('称呼');
    expect(fieldLabel('name', true)).toBe('群名称');
    expect(editableField(snapshot, 'rules')).toBe(false);
    expect(editableField(snapshot, 'name')).toBe(false);
    expect(profileDiff(snapshot, { name: '', rules: 'other', interests: ' 徒步 ' })).toEqual({ interests: '徒步' });
  });

  it('首屏只显示建议和版本计数，不预展开证据；只读时禁用自动建议切换', async () => {
    const { EvolutionPanel } = await import(panel);
    const html = renderToStaticMarkup(createElement(EvolutionPanel, {
      snapshot, description: '当前成员', impact: '群共享', group: false, writable: false,
      onSaved: vi.fn(), onRefresh: vi.fn(), onJump: vi.fn(),
    }));
    for (const label of ['画像建议', '版本记录', '字段保护', '只读', '自动建议']) expect(html).toContain(label);
    expect(html).toMatch(/data-new="true">1</);
    expect(html).toContain('disabled');
    expect(html).not.toMatch(/我在周末经常徒步|秋天出游|确认采纳|恢复之前的值/);
  });

  it('每类操作仅提交已核对对象、版本和动作参数，不回传证据与历史原文', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ ...snapshot, version: 'c'.repeat(64) })));
    vi.stubGlobal('fetch', fetch);
    const actions: EvolutionAction[] = [{ action: 'enable' }, { action: 'disable' }, { action: 'unlock', field: 'name' },
      { action: 'lock', field: 'interests' }, { action: 'accept', id: 'suggestion-1' }, { action: 'dismiss', id: 'suggestion-1' },
      { action: 'append', id: 'suggestion-1' },
      { action: 'restore', id: 'history-1', confirmClear: true }];
    for (const action of actions) {
      const result = await submitEvolution(snapshot, action);
      expect(result.version).toBe('c'.repeat(64));
      const [path, request] = fetch.mock.calls.at(-1)!;
      expect(path).toBe('/api/cognitive/portrait-fields');
      expect(request.method).toBe('PUT');
      expect(JSON.parse(request.body)).toEqual({ scopeKey: snapshot.scopeKey, uid: snapshot.uid, version: snapshot.version, ...action });
    }
    fetch.mockResolvedValueOnce(Response.json({ ...snapshot, uid: '6' }));
    await expect(submitEvolution(snapshot, { action: 'disable' })).rejects.toThrow('画像范围');
    fetch.mockResolvedValueOnce(Response.json({ code: 'suggestion_stale' }, { status: 409 }));
    await expect(submitEvolution(snapshot, { action: 'accept', id: 'suggestion-1' })).rejects.toMatchObject({ status: 409, data: { code: 'suggestion_stale' } });
    expect(fetch).toHaveBeenCalledTimes(actions.length + 2);
  });
});
