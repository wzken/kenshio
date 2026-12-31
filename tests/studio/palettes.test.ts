import { describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE_ID, DEFAULT_TEXTURE_MODE, getPaletteById, PALETTES } from '../../web/src/lib/palettes.ts';

function luminance(color: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('Studio palette contrast', () => {
  it('defaults to the clean neutral graphite theme with canvas texture disabled', () => {
    expect(DEFAULT_PALETTE_ID).toBe('graphite');
    expect(DEFAULT_TEXTURE_MODE).toBe('off');
    expect(PALETTES).toHaveLength(8);
    expect(PALETTES.some((p) => p.surfaceStyle === 'glass')).toBe(true);
    const original = getPaletteById('graphite');
    expect(getPaletteById('missing')).toBe(original);
    expect(original.light).toMatchObject({ bg: '#f7f8fa', surface: '#ffffff', brand: '#18181b', brandFg: '#18181b', chatUserBg: '#18181b', bgWash: 'none' });
    expect(original.dark).toMatchObject({ bg: '#090a0d', surface: '#111318', brand: '#e4e4e7', brandFg: '#f4f4f5', chatUserBg: '#262934', bgWash: 'none' });
  });

  it('preserves the saved theme choices and keeps each canvas, accent and message bubble distinct', () => {
    const keys = ['graphite', 'cobalt', 'indigo', 'glass-night', 'aurora-mist', 'jade', 'amber', 'rose'];
    for (const id of keys) expect(getPaletteById(id).id).toBe(id);
    for (const mode of ['light', 'dark'] as const) {
      for (const key of ['bg', 'brand', 'chatUserBg'] as const) {
        expect(new Set(PALETTES.map(preset => preset[mode][key])).size).toBe(keys.length);
      }
    }
  });

  it.each(PALETTES.filter(preset => preset.id !== DEFAULT_PALETTE_ID))('$id keeps labels, selections and focus rings readable across surfaces', preset => {
    for (const t of [preset.light, preset.dark]) {
      for (const bg of [t.bg, t.surface, t.surfaceSubtle, t.surfaceHover, t.inputBg, t.brandSoft, t.chatAiBg]) {
        expect(contrast(t.text, bg)).toBeGreaterThanOrEqual(7);
        expect(contrast(t.muted, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.brandFg, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(t.ring, bg)).toBeGreaterThanOrEqual(3);
      }
      expect(t.bgWash !== 'none').toBe(preset.surfaceStyle === 'glass');
    }
  });

  it.each(PALETTES)('$id meets WCAG AA for text, buttons, and user-message bubbles in both modes', ({ light, dark }) => {
    for (const tokens of [light, dark]) {
      expect(contrast(tokens.text, tokens.surface)).toBeGreaterThanOrEqual(7);
      expect(contrast(tokens.muted, tokens.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.brandBtnFg, tokens.brand)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.brandBtnFg, tokens.brandHover)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.chatUserFg, tokens.chatUserBg)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
