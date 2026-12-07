import { describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE_ID, DEFAULT_TEXTURE_MODE, PALETTES } from '../../web/src/lib/palettes.ts';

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
