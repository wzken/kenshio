import { describe, expect, it, vi } from 'vitest';
import { createPersonaResolver } from '../../src/engine/persona-resolve.ts';
import { createLiveHarness, groupEvent } from './live-harness.ts';

describe('kernel /人格 slash command', () => {
  it('uses the exact scope before the bot default and never looks up transport session IDs', async () => {
    const h = await createLiveHarness();
    try {
      const { personas } = h.ctx.sessionAccess;
      personas.create({ id: 'p1', name: '栞汐', body: '全局默认' });
      personas.create({ id: 'bot', name: '账号角色', body: '账号默认' });
      personas.bindSession('bot:qq-team', 'bot');
      const lookup = vi.spyOn(personas, 'personaForSession');
      const bind = vi.spyOn(personas, 'bindSession');
      const tool = h.ctx.pipeline.listTools().find(t => t.name === 'kernel_persona')!.spec;
      expect(tool.slashCommand).toBe('人格');
      const scopeKey = 'qq-team:group:100:sender:u1';
      const event = groupEvent({ platform: 'onebot-team', scopeKey });
      const call = { event, signal: new AbortController().signal };
      const list = String(await tool.execute({}, call));
      expect(list).toContain('栞汐');
      expect(list).toContain('● 账号角色');
      expect(lookup.mock.calls).toEqual([[scopeKey], ['bot:qq-team']]);
      const resolver = createPersonaResolver({ personas });
      expect(resolver.resolve({ scopeKey })).toBe('bot');
      expect(await tool.execute({ _raw: '栞汐' }, call)).toContain('已绑定');
      expect(bind).toHaveBeenCalledWith(scopeKey, 'p1');
      expect(resolver.resolve({ scopeKey })).toBe('p1');
      expect(resolver.resolve({ scopeKey: 'qq-team:group:100' })).toBe('bot');
      expect(resolver.resolve({ scopeKey: 'qq:group:100' })).toBe('p1');
      expect(event.sessionId).toBe('group:100');
      expect(lookup).not.toHaveBeenCalledWith(event.sessionId);
    } finally {
      await h.close();
    }
  });
});
