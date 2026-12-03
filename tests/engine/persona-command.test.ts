import { describe, expect, it, vi } from 'vitest';
import type { Context, PersonaStore, ToolSpec } from '../../src/contracts.ts';
import { registerPersonaSlash } from '../../src/engine/persona-command.ts';

describe('kernel /人格 slash command', () => {
  it('lists personas and binds the current session', async () => {
    const specs: ToolSpec[] = [];
    const bindSession = vi.fn();
    const personas = {
      list: () => [{
        id: 'p1',
        name: '栞汐',
        body: '',
        beginDialogs: [],
        toolMode: 'all',
        selectedTools: [],
        errorReply: '',
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      }],
      personaForSession: () => undefined,
      bindSession,
    } as unknown as PersonaStore;
    const ctx = {
      pipeline: { registerTool: (spec: ToolSpec) => { specs.push(spec); return () => {}; } },
    } as unknown as Context;
    registerPersonaSlash(ctx, personas);
    const tool = specs[0]!;
    expect(tool.slashCommand).toBe('人格');
    const list = String(await tool.execute({}, { event: { sessionId: 'qq:group:1' } as never, signal: new AbortController().signal }));
    expect(list).toContain('栞汐');
    const bound = String(await tool.execute({ _raw: '栞汐' }, { event: { sessionId: 'qq:group:1' } as never, signal: new AbortController().signal }));
    expect(bound).toContain('已绑定');
    expect(bindSession).toHaveBeenCalledWith('qq:group:1', 'p1');
  });
});
