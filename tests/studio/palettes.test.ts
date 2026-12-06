import { describe, expect, it } from 'vitest';
import { PALETTES } from '../../web/src/lib/palettes.ts';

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
  it.each(PALETTES)('$id meets WCAG AA for button and user-message text in both modes', ({ light, dark }) => {
    for (const tokens of [light, dark]) {
      expect(contrast(tokens.brandBtnFg, tokens.brand)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.brandBtnFg, tokens.brandHover)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens.chatUserFg, tokens.chatUserBg)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
