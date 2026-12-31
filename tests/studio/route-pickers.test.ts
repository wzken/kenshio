import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelsPayload, RoleRouteConfig } from '../../web/src/types.ts';
import { editTaskRole, taskModelOptions } from '../../web/src/views/models/format.ts';

const panelPath = '../../web/src/views/models/TaskRoutingPanel.tsx';
const utilsPath = '../../web/src/lib/utils.ts';
const apiPath = '../../web/src/views/models/api.ts';
const caps = { vision: false, tools: false, reasoning: false, jsonMode: false, embedding: false };
const data: ModelsPayload = {
  endpoints: { endpoints: [
    { id: 'cloud', protocol: 'openai', baseUrl: '' },
    { id: 'local', protocol: 'ollama', baseUrl: '' },
    { id: 'off', protocol: 'openai', baseUrl: '', enabled: false },
    { id: 'builtin', protocol: 'builtin', baseUrl: '' },
  ] },
  catalog: Object.fromEntries(['cloud/main', 'cloud/backup', 'cloud/off', 'cloud/embed', 'cloud/judge',
    'local/model', 'local/judge', 'off/model', 'builtin/model', 'missing/model'].map(uid => {
    const [endpointId, modelId] = uid.split('/');
    return [uid, { uid, endpointId, modelId, capabilities: { ...caps, decision: modelId === 'judge' } }];
  })),
  overrides: {
    'cloud/off': { enabled: false }, 'cloud/backup': { capabilities: { vision: true } },
    'cloud/embed': { capabilities: { embedding: true } },
  },
};

async function render(roles: Record<string, RoleRouteConfig>) {
  const { TaskRoutingPanel } = await import(panelPath);
  return renderToStaticMarkup(createElement(TaskRoutingPanel, {
    snapshot: { roles, embedProfiles: {}, warnings: [] }, modelsData: data, onSaved: vi.fn(), showToast: vi.fn(),
  }));
}

afterEach(() => { vi.restoreAllMocks(); });

describe('任务路由主备模型', () => {
  it('空快照也渲染六行独立的主备选择器，标签不依赖占位符', async () => {
    const html = await render({});
    for (const role of ['chat', 'vision', 'asr', 'distill', 'judge', 'coding']) {
      const row = html.split(`data-route-role="${role}"`)[1]?.split('data-route-role=')[0];
      expect(row).toContain('data-route-field="primary"');
      expect(row).toContain('data-route-field="fallback"');
      expect(row).toContain('>主模型<');
      expect(row).toContain('>备用模型<');
      expect(row).toContain('交换主备');
    }
    expect(html).not.toContain('data-route-role="embed_text"');
  });

  it('重新挂载回显仅备用、已选主备和不可用引用，并可分别清除', async () => {
    const html = await render({ chat: { fallback: 'cloud/backup' }, asr: { primary: 'cloud/main', fallback: 'cloud/backup' },
      judge: { primary: 'cloud/off' }, coding: { primary: 'cloud/main', fallback: 'cloud/main' } });
    expect(html).toContain('仅备用 · 优先使用');
    expect(html).toContain('aria-label="清除主力对话模型的备用模型"');
    expect(html).toContain('aria-label="清除语音转写的主模型"');
    expect(html).toContain('aria-label="交换语音转写的主备模型"');
    expect(html).toContain('主模型不可用');
    expect(html).toContain('主模型与备用模型不能相同');
    expect(html).toContain('>cloud/backup<');
    expect(html).toContain('>备用模型<');
  });

  it('按生效的能力、协议和启用状态筛选，排除无来源和内置条目', () => {
    const options = taskModelOptions(data);
    for (const role of ['chat', 'coding', 'distill']) {
      expect([...options[role]!]).toEqual(['cloud/main', 'cloud/backup', 'local/model']);
    }
    expect([...options.vision!]).toEqual(['cloud/backup']);
    expect([...options.asr!]).toEqual(['cloud/main', 'cloud/backup']);
    expect([...options.judge!]).toEqual(['cloud/main', 'cloud/backup', 'cloud/judge', 'local/model']);
  });

  it('交换、清除不丢参数，刷新不改变编辑基线，改回原值不发补丁', () => {
    const chat = { primary: 'cloud/main', fallback: 'cloud/backup', params: { temperature: 0 } };
    const roles = { chat, vision: { fallback: 'cloud/backup' }, embed_text: { primary: 'cloud/embed' } };
    const swap = editTaskRole({}, roles, 'chat', { primary: chat.fallback, fallback: chat.primary });
    expect(swap).toEqual({ chat: { expected: chat, next: { primary: 'cloud/backup', fallback: 'cloud/main', params: chat.params } } });
    const clear = editTaskRole(swap, { chat: { primary: 'local/model' } }, 'chat', { primary: '' });
    expect(clear).toEqual({ chat: { expected: chat, next: { fallback: 'cloud/main', params: chat.params } } });
    expect(editTaskRole(clear, roles, 'chat', chat)).toEqual({});
    expect(editTaskRole({}, roles, 'vision', { fallback: '' })).toEqual({ vision: { expected: roles.vision, next: null } });
  });

  it('只 PATCH 改动角色，冲突不回退整表写入，成功快照可再次渲染', async () => {
    const utils = await import(utilsPath);
    const { patchTaskRoles } = await import(apiPath);
    const changes = editTaskRole({}, {}, 'chat', { fallback: 'cloud/backup' });
    const api = vi.spyOn(utils, 'api').mockRejectedValueOnce(Object.assign(new Error(), { status: 409 }))
      .mockResolvedValueOnce({ ok: true, roles: { chat: changes.chat!.next }, embedProfiles: {}, warnings: [] });
    await expect(patchTaskRoles(changes)).rejects.toMatchObject({ status: 409 });
    expect(api).toHaveBeenCalledExactlyOnceWith('PATCH', '/api/models/roles', {
      changes: { chat: { expected: null, next: { fallback: 'cloud/backup' } } },
    });
    const saved = await patchTaskRoles(changes);
    expect(await render(saved.roles)).toContain('仅备用 · 优先使用');
  });
});
