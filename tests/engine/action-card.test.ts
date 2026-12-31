import { describe, expect, it } from 'vitest';
import { normalizeActionCardRoute, sanitizeActionCards } from '../../src/engine/action-card.ts';
import { normalizeStudioRoute, parseActionCard } from '../../web/src/lib/action-card.ts';

describe('Studio action card destinations', () => {
  it.each(['bots/platforms', 'config/ai', 'observability/conversations', 'extensions/mcp', 'extensions/skills', 'cognitive/space'])('accepts %s in both gates', route => {
    expect(normalizeActionCardRoute(`#${route}`)).toBe(route);
    expect(normalizeStudioRoute(`#${route}`)).toBe(route);
  });

  it.each(['config/platforms', 'configs', 'config/raw-json', 'data/conversations', 'extensions/mcp-skills',
    'ext:ext-subagent', 'config/ai/extra', '//config/ai', 'constructor'])('downgrades the entire card for %s', route => {
    const json = JSON.stringify({ title: '导航', actions: [
      { kind: 'prompt', label: '继续', prompt: '下一步' }, { kind: 'navigate', label: '打开', route },
    ] });
    expect(parseActionCard(json)).toBeUndefined();
    expect(sanitizeActionCards(['```action-card', json, '```'].join('\n'))).toBe(['```json', json, '```'].join('\n'));
  });
});
