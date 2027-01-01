import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { understandPersona } from '../../src/shared/social-profile.ts';
import { decideSocial, readScene } from '../../src/shared/social-scene.ts';
import { fetchProactive, saveProactive } from '../../web/src/lib/studio-api.ts';
import { actionNames, modeNames, previewLines, scenes } from '../../web/src/views/extensions/persona-preview.ts';

const previewPath = '../../web/src/views/extensions/PersonaPreview.tsx';
const policyPath = '../../web/src/views/cognitive/ProactiveConfigCard.tsx';
const key = 'qq:group:100';
afterEach(() => vi.unstubAllGlobals());

describe('人格预演与本群相处方式', () => {
  it('runs the same predictor on actual drafts, compares to the original and never calls a model or writes preferences', async () => {
    const { PersonaPreview } = await import(previewPath);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const original = '只在被叫到时回应。';
    const body = '性格活泼，热爱独立游戏。';
    const onEdit = vi.fn();
    const html = renderToStaticMarkup(createElement(PersonaPreview, { name: '小舟', body, original, onEdit, proactiveOff: true, memeOff: true }));
    const scene = readScene(previewLines(scenes[0].script, '小舟'));
    const decision = decideSocial({ scene, profile: understandPersona(body), mode: 'natural', now: scene.current.at });
    expect(html).toContain(actionNames[decision.action]);
    expect(html).toContain(decision.reason);
    expect(html).toContain('原版人格会保持沉默');
    expect(html).toContain('已禁用主动发言');
    expect(html).toContain('不上传示例');
    expect(onEdit).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('models distinct speakers, bot mentions, non-bot targets and images in a bounded local script', () => {
    const lines = previewLines('甲：@小舟 在吗？\n乙: @丙 图片呢？\n乙：[图片] 哈哈哈\n@机器人 帮忙看下', '小舟');
    expect(lines.map(row => row.target)).toEqual(['bot', 'other', 'open', 'bot']);
    expect(lines[2]).toMatchObject({ speaker: '乙', image: true });
    expect(previewLines('甲：@bot @乙 看下', '小舟')[0]?.target).toBe('other');
    expect(previewLines('甲：来啦\n'.repeat(50), '小舟')).toHaveLength(12);
    expect(previewLines(' \n\r\n', '小舟')).toEqual([]);
    expect(readScene(previewLines(scenes[0].script, '小舟')).repeats).toBe(3);
  });

  it('keeps group-only choices out of private chat and distinguishes service availability from saved settings', async () => {
    const { ProactiveConfigCard } = await import(policyPath);
    const card = (scopeKey: string, runtimeEnabled = false, learningEnabled = true) => renderToStaticMarkup(createElement(ProactiveConfigCard, {
      scopeKey, learningEnabled, onSaved: vi.fn(), proactive: { config: { enabled: true, allowedScopes: [] }, runtimeEnabled, version: 'fixture' },
    }));
    const group = card(key);
    const personal = card('qq:private:100');
    for (const label of Object.values(modeNames)) {
      expect(group).toContain(label);
      expect(personal).not.toContain(label);
    }
    expect(group).toContain('整机主动互动未开启');
    expect(group).toContain('本空间未开启');
    expect(group).toContain('当前沿用定时策略');
    expect(group).toContain('data-config-dirty="false"');
    expect(card(key, true, false)).toContain('实时接话暂停');
    expect(card('web:group:demo', true)).toContain('只适用于 OneBot 或 Telegram');
    expect(card('qq-game:group:100', true)).not.toContain('只适用于 OneBot 或 Telegram');
  });

  it('sends the exact version and confirmation with the scope; rejects missing versions and conflicts', async () => {
    const config = { enabled: false, allowedScopes: [], participation: 'natural' as const };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ config, version: 'v1', runtimeEnabled: false }))
      .mockResolvedValueOnce(Response.json({ config, version: 'v2' }))
      .mockResolvedValueOnce(Response.json({ error: '策略已变化' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ config, runtimeEnabled: true }));
    vi.stubGlobal('fetch', fetch);
    const data = await fetchProactive(key);
    expect(data.config).toEqual(config);
    expect(await saveProactive(key, config, data.version, true)).toEqual({ config, version: 'v2' });
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ scopeKey: key, config, version: 'v1', confirmParticipation: true });
    await expect(saveProactive(key, config, data.version, true)).rejects.toMatchObject({ status: 409 });
    await expect(fetchProactive(key)).rejects.toThrow(/版本/);
    await expect(saveProactive(key, config, '', true)).rejects.toThrow(/重新读取/);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps an absent quiet interval distinct from accepting the default, including after changing the hours back', async () => {
    const { proactiveDraft, mergeProactiveChanges } = await import(policyPath);
    const stored = { enabled: true, allowedScopes: [], participation: 'natural', timezone: 'Asia/Shanghai' };
    const saved = proactiveDraft(stored, key);
    const suggestion = proactiveDraft(null, key).quietHours;
    expect(suggestion).toEqual({ start: '23:00', end: '08:00' });
    expect(saved.quietHours).toBeUndefined();
    const byMode = { ...saved, participation: 'lively' };
    expect(mergeProactiveChanges(stored, saved, byMode)).toEqual({ ...stored, participation: 'lively' });
    expect(mergeProactiveChanges(stored, saved, { ...saved, hourlyQuota: 1 })).not.toHaveProperty('quietHours');
    const edited = { ...saved, quietHours: { ...suggestion, start: '22:00' } };
    const restored = { ...edited, quietHours: { ...edited.quietHours, start: '23:00' } };
    for (const draft of [{ ...saved, quietHours: suggestion }, restored]) {
      expect(JSON.stringify(draft)).not.toBe(JSON.stringify(saved));
      expect(mergeProactiveChanges(stored, saved, draft)).toEqual({ ...stored, quietHours: suggestion });
    }
    expect(proactiveDraft(stored, key)).toEqual(saved);
    expect(proactiveDraft(stored, 'qq:group:200').quietHours).toBeUndefined();
  });

  it('preserves saved custom quiet hours and their own time zone on unrelated edits or refreshed data', async () => {
    const { proactiveDraft, mergeProactiveChanges } = await import(policyPath);
    const quietHours = { start: '21:00', end: '09:00', timezone: 'Asia/Tokyo' };
    const stored = { enabled: false, allowedScopes: [], timezone: 'UTC', quietHours };
    const saved = proactiveDraft(stored, key);
    expect(saved.quietHours).toEqual(quietHours);
    expect(mergeProactiveChanges(stored, saved, { ...saved, participation: 'natural' })).toEqual({ ...stored, participation: 'natural' });
    const changed = { ...saved, quietHours: { ...saved.quietHours, start: '22:00' } };
    expect(mergeProactiveChanges(stored, saved, changed)).toEqual({ ...stored, quietHours: { ...quietHours, start: '22:00' } });
    expect(proactiveDraft(stored, key)).toEqual(saved);
  });

  it('reports actual room limits rather than advertising a preset on existing rooms', async () => {
    const { ProactiveConfigCard } = await import(policyPath);
    const html = renderToStaticMarkup(createElement(ProactiveConfigCard, { scopeKey: key, learningEnabled: true, onSaved: vi.fn(),
      proactive: { runtimeEnabled: true, version: 'fixture', config: { enabled: true, allowedScopes: [key], participation: 'lively',
        dailyQuota: 7, hourlyQuota: 1, cooldownMinutes: 70, hush: { enabled: true }, rhythm: { enabled: false } } } }));
    for (const text of ['每小时最多 1 次', '24 小时最多 7 次', '间隔至少 70 分钟', '未设免打扰', '热聊保护关闭', '收到明确制止会暂停']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('定时互动预设');
  });
});
