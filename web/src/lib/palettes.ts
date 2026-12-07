/**
 * web/src/lib/palettes.ts — 8 套精调控制台主题（纯净中性底板 + 亮暗双模严校 + 可选轻玻璃光影）。
 *
 * 设计约束：
 * 1. 90% 中性画布：亮色纯白卡面 + 极浅冷灰画布 + 石墨字；暗色纯炭黑/深海夜黑 + 雪白字，彻底告别全屏脏染色。
 * 2. 语义状态色（success / warning / danger / info）保持独立，不随主题污染。
 * 3. 所有主题在亮/暗双模下均通过 WCAG AA（>= 4.5:1）按钮与气泡文字对比度校验。
 * 4. 零运行时重绘开销：切换时只写 CSS 自定义属性与 `data-palette` / `data-surface` / `data-texture`。
 */

export type PaletteGroupId = 'studio' | 'glass' | 'natural';

export type PaletteSurfaceStyle = 'solid' | 'glass';

export type PaletteTextureId =
  | 'film-grain'
  | 'fluted-glass'
  | 'hex-dots'
  | 'led-matrix'
  | 'contour-bands'
  | 'wave-lines';

export type TextureMode = 'off' | 'subtle' | 'rich';

export interface PaletteModeTokens {
  bg: string;
  surface: string;
  surfaceSubtle: string;
  surfaceHover: string;
  inputBg: string;
  text: string;
  muted: string;
  border: string;
  borderStrong: string;
  brand: string;
  brandHover: string;
  brandFg: string;
  brandBtnFg: string;
  brandSoft: string;
  brandBorder: string;
  ring: string;
  chatUserBg: string;
  chatUserFg: string;
  chatAiBg: string;
  chatAiBorder: string;
  heroBg: string;
  bannerBg: string;
  bgWash: string;
  textureInk: string;
}

export interface PalettePreset {
  id: string;
  index: string;
  name: string;
  zhName: string;
  summary: string;
  group: PaletteGroupId;
  surfaceStyle: PaletteSurfaceStyle;
  texture: PaletteTextureId;
  textureLabel: string;
  stops: readonly [string, string, string, string, string];
  light: PaletteModeTokens;
  dark: PaletteModeTokens;
}

export const PALETTE_GROUPS: ReadonlyArray<{ id: PaletteGroupId; label: string }> = [
  { id: 'studio', label: '极简工作台' },
  { id: 'glass', label: '光影轻玻璃' },
  { id: 'natural', label: '克制自然色' },
];

export const PALETTE_STORAGE_KEY = 'kenshio_palette';
export const TEXTURE_STORAGE_KEY = 'kenshio_texture_mode';
export const DEFAULT_PALETTE_ID = 'graphite';
export const DEFAULT_TEXTURE_MODE: TextureMode = 'off';

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function mixHex(a: string, b: string, weightB: number): string {
  const [ar, ag, ab] = parseHexRgb(a);
  const [br, bg, bb] = parseHexRgb(b);
  const w = Math.max(0, Math.min(1, weightB));
  return rgbToHex(ar * (1 - w) + br * w, ag * (1 - w) + bg * w, ab * (1 - w) + bb * w);
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function pickForeground(bg1: string, bg2: string): string {
  const dark = '#090a0d';
  const light = '#ffffff';
  const darkMin = Math.min(contrastRatio(dark, bg1), contrastRatio(dark, bg2));
  const lightMin = Math.min(contrastRatio(light, bg1), contrastRatio(light, bg2));
  return darkMin >= lightMin ? dark : light;
}

interface CleanThemeSpec {
  lightBg?: string;
  lightSubtle?: string;
  lightBrand: string;
  lightBrandHover?: string;
  lightBrandFg?: string;
  lightBrandRgb: string;
  lightHero: string;
  lightWash?: string;
  darkBg?: string;
  darkSurface?: string;
  darkSubtle?: string;
  darkBrand: string;
  darkBrandHover?: string;
  darkBrandFg: string;
  darkBrandRgb: string;
  darkChatUserBg?: string;
  darkHero: string;
  darkWash?: string;
  glass?: boolean;
}

function makeTokens(cfg: CleanThemeSpec): { light: PaletteModeTokens; dark: PaletteModeTokens } {
  const lightBg = cfg.lightBg ?? '#f7f8fa';
  const lightSubtle = cfg.lightSubtle ?? '#f0f2f5';
  const lightBrandHover = cfg.lightBrandHover ?? mixHex(cfg.lightBrand, '#000000', 0.14);
  const lightBtnFg = pickForeground(cfg.lightBrand, lightBrandHover);

  const darkBg = cfg.darkBg ?? '#0a0b0e';
  const darkSurface = cfg.darkSurface ?? '#12141a';
  const darkSubtle = cfg.darkSubtle ?? '#1a1d25';
  const darkBrandHover = cfg.darkBrandHover ?? mixHex(cfg.darkBrand, '#ffffff', 0.14);
  const darkBtnFg = pickForeground(cfg.darkBrand, darkBrandHover);
  const darkChatUserBg = cfg.darkChatUserBg ?? mixHex(darkSubtle, cfg.darkBrand, 0.28);
  const darkChatUserFg = pickForeground(darkChatUserBg, darkChatUserBg);

  return {
    light: {
      bg: lightBg,
      surface: '#ffffff',
      surfaceSubtle: lightSubtle,
      surfaceHover: mixHex(lightSubtle, '#0f172a', 0.03),
      inputBg: '#ffffff',
      text: '#111318',
      muted: '#5c6470',
      border: 'rgba(15, 23, 42, 0.08)',
      borderStrong: 'rgba(15, 23, 42, 0.15)',
      brand: cfg.lightBrand,
      brandHover: lightBrandHover,
      brandFg: cfg.lightBrandFg ?? cfg.lightBrand,
      brandBtnFg: lightBtnFg,
      brandSoft: `rgba(${cfg.lightBrandRgb}, 0.08)`,
      brandBorder: `rgba(${cfg.lightBrandRgb}, 0.22)`,
      ring: `rgba(${cfg.lightBrandRgb}, 0.24)`,
      chatUserBg: cfg.lightBrand,
      chatUserFg: lightBtnFg,
      chatAiBg: '#ffffff',
      chatAiBorder: 'rgba(15, 23, 42, 0.09)',
      heroBg: cfg.lightHero,
      bannerBg: cfg.lightHero,
      bgWash: cfg.lightWash ?? 'none',
      textureInk: 'rgba(15, 23, 42, 0.045)',
    },
    dark: {
      bg: darkBg,
      surface: darkSurface,
      surfaceSubtle: darkSubtle,
      surfaceHover: mixHex(darkSubtle, '#ffffff', 0.05),
      inputBg: mixHex(darkBg, darkSurface, 0.55),
      text: '#f3f4f6',
      muted: '#949ba8',
      border: cfg.glass ? 'rgba(255, 255, 255, 0.11)' : 'rgba(255, 255, 255, 0.08)',
      borderStrong: cfg.glass ? 'rgba(255, 255, 255, 0.20)' : 'rgba(255, 255, 255, 0.16)',
      brand: cfg.darkBrand,
      brandHover: darkBrandHover,
      brandFg: cfg.darkBrandFg,
      brandBtnFg: darkBtnFg,
      brandSoft: `rgba(${cfg.darkBrandRgb}, 0.14)`,
      brandBorder: `rgba(${cfg.darkBrandRgb}, 0.30)`,
      ring: `rgba(${cfg.darkBrandRgb}, 0.30)`,
      chatUserBg: darkChatUserBg,
      chatUserFg: darkChatUserFg,
      chatAiBg: darkSurface,
      chatAiBorder: cfg.glass ? 'rgba(255, 255, 255, 0.11)' : 'rgba(255, 255, 255, 0.08)',
      heroBg: cfg.darkHero,
      bannerBg: cfg.darkHero,
      bgWash: cfg.darkWash ?? 'none',
      textureInk: 'rgba(255, 255, 255, 0.055)',
    },
  };
}

export const PALETTES: readonly PalettePreset[] = [
  // ==================== 1. 极简工作台 ====================
  {
    id: 'graphite',
    index: '01/08',
    name: 'Graphite',
    zhName: '极简石墨',
    summary: '纯净黑白灰底板与高对比反色主按钮，零视觉噪音',
    group: 'studio',
    surfaceStyle: 'solid',
    texture: 'film-grain',
    textureLabel: '细微颗粒',
    stops: ['#F7F8FA', '#D4D7DF', '#5C6470', '#1B1E26', '#0A0B0E'],
    ...makeTokens({
      lightBg: '#f7f8fa',
      lightSubtle: '#eff1f5',
      lightBrand: '#18181b',
      lightBrandHover: '#27272a',
      lightBrandFg: '#18181b',
      lightBrandRgb: '24, 24, 27',
      lightHero: 'linear-gradient(145deg, #111318 0%, #1d2028 58%, #2a2f3a 100%)',
      darkBg: '#090a0d',
      darkSurface: '#111318',
      darkSubtle: '#191c24',
      darkBrand: '#e4e4e7',
      darkBrandHover: '#ffffff',
      darkBrandFg: '#f4f4f5',
      darkBrandRgb: '228, 228, 231',
      darkChatUserBg: '#262934',
      darkHero: 'linear-gradient(145deg, #11131a 0%, #191d27 58%, #242938 100%)',
    }),
  },
  {
    id: 'cobalt',
    index: '02/08',
    name: 'Cobalt',
    zhName: '钴蓝澄空',
    summary: '干净冷灰画布配澄澈钴蓝焦点，清爽耐看',
    group: 'studio',
    surfaceStyle: 'solid',
    texture: 'led-matrix',
    textureLabel: '微距点阵',
    stops: ['#F6F8FC', '#DBEAFE', '#60A5FA', '#2563EB', '#0E1729'],
    ...makeTokens({
      lightBg: '#f7f8fb',
      lightSubtle: '#eff2f8',
      lightBrand: '#2563eb',
      lightBrandHover: '#1d4ed8',
      lightBrandFg: '#1d4ed8',
      lightBrandRgb: '37, 99, 235',
      lightHero: 'linear-gradient(145deg, #0f172a 0%, #1e3a8a 58%, #2563eb 100%)',
      darkBg: '#090b10',
      darkSurface: '#11141c',
      darkSubtle: '#181d29',
      darkBrand: '#60a5fa',
      darkBrandHover: '#93c5fd',
      darkBrandFg: '#93c5fd',
      darkBrandRgb: '96, 165, 250',
      darkChatUserBg: '#1d4ed8',
      darkHero: 'linear-gradient(145deg, #0c1222 0%, #172554 58%, #1d4ed8 100%)',
    }),
  },
  {
    id: 'indigo',
    index: '03/08',
    name: 'Indigo',
    zhName: '靛蓝星轨',
    summary: '极简炭黑底配克制靛蓝强调，理性利落',
    group: 'studio',
    surfaceStyle: 'solid',
    texture: 'hex-dots',
    textureLabel: '六角微点',
    stops: ['#F7F7FC', '#E0E7FF', '#818CF8', '#4F46E5', '#111124'],
    ...makeTokens({
      lightBg: '#f7f8fb',
      lightSubtle: '#eff0f8',
      lightBrand: '#4f46e5',
      lightBrandHover: '#4338ca',
      lightBrandFg: '#4338ca',
      lightBrandRgb: '79, 70, 229',
      lightHero: 'linear-gradient(145deg, #131129 0%, #312e81 58%, #4f46e5 100%)',
      darkBg: '#090a10',
      darkSurface: '#11131d',
      darkSubtle: '#191c2b',
      darkBrand: '#818cf8',
      darkBrandHover: '#a5b4fc',
      darkBrandFg: '#a5b4fc',
      darkBrandRgb: '129, 140, 248',
      darkChatUserBg: '#4338ca',
      darkHero: 'linear-gradient(145deg, #0f1024 0%, #272466 58%, #4338ca 100%)',
    }),
  },

  // ==================== 2. 光影轻玻璃 ====================
  {
    id: 'glass-night',
    index: '04/08',
    name: 'Glass night',
    zhName: '夜光玻璃',
    summary: '深空蓝黑底 + 顶部克制紫青柔光 + 1px 玻璃高光描边',
    group: 'glass',
    surfaceStyle: 'glass',
    texture: 'fluted-glass',
    textureLabel: '长虹玻璃',
    stops: ['#080C1B', '#141D38', '#7C5CFF', '#22D3EE', '#E2E8F0'],
    ...makeTokens({
      glass: true,
      lightBg: '#f4f6fb',
      lightSubtle: '#ebeef7',
      lightBrand: '#4f46e5',
      lightBrandHover: '#4338ca',
      lightBrandFg: '#4338ca',
      lightBrandRgb: '79, 70, 229',
      lightHero: 'linear-gradient(135deg, #0b1026 0%, #241e5c 52%, #134e6f 100%)',
      lightWash:
        'radial-gradient(ellipse 62% 38% at 88% -6%, rgba(124, 92, 255, 0.10) 0%, transparent 65%), radial-gradient(ellipse 52% 34% at 10% 106%, rgba(34, 211, 238, 0.08) 0%, transparent 64%)',
      darkBg: '#080c1b',
      darkSurface: '#10172b',
      darkSubtle: '#17213c',
      darkBrand: '#a78bfa',
      darkBrandHover: '#c4b5fd',
      darkBrandFg: '#c4b5fd',
      darkBrandRgb: '167, 139, 250',
      darkChatUserBg: '#3b2f8c',
      darkHero: 'linear-gradient(135deg, #0b1026 0%, #261e61 52%, #104968 100%)',
      darkWash:
        'radial-gradient(ellipse 58% 42% at 86% -8%, rgba(124, 92, 255, 0.22) 0%, transparent 66%), radial-gradient(ellipse 48% 36% at 8% 104%, rgba(34, 211, 238, 0.14) 0%, transparent 64%)',
    }),
  },
  {
    id: 'aurora-mist',
    index: '05/08',
    name: 'Aurora mist',
    zhName: '极光冰蓝',
    summary: '冰川青蓝微光与通透磨砂浮层，冷静通透',
    group: 'glass',
    surfaceStyle: 'glass',
    texture: 'wave-lines',
    textureLabel: '微光水纹',
    stops: ['#071019', '#102235', '#0284C7', '#38BDF8', '#E0F2FE'],
    ...makeTokens({
      glass: true,
      lightBg: '#f4f8fb',
      lightSubtle: '#eaf1f7',
      lightBrand: '#0369a1',
      lightBrandHover: '#075985',
      lightBrandFg: '#0369a1',
      lightBrandRgb: '3, 105, 161',
      lightHero: 'linear-gradient(135deg, #081829 0%, #0c3b5e 55%, #0284c7 100%)',
      lightWash:
        'radial-gradient(ellipse 60% 38% at 90% -6%, rgba(14, 165, 233, 0.10) 0%, transparent 64%), radial-gradient(ellipse 46% 32% at 8% 106%, rgba(56, 189, 248, 0.08) 0%, transparent 62%)',
      darkBg: '#071019',
      darkSurface: '#0f1b29',
      darkSubtle: '#16273a',
      darkBrand: '#38bdf8',
      darkBrandHover: '#7dd3fc',
      darkBrandFg: '#7dd3fc',
      darkBrandRgb: '56, 189, 248',
      darkChatUserBg: '#075985',
      darkHero: 'linear-gradient(135deg, #071422 0%, #0d3352 55%, #0369a1 100%)',
      darkWash:
        'radial-gradient(ellipse 58% 40% at 88% -8%, rgba(56, 189, 248, 0.18) 0%, transparent 65%), radial-gradient(ellipse 46% 34% at 10% 105%, rgba(14, 165, 233, 0.11) 0%, transparent 62%)',
    }),
  },

  // ==================== 3. 克制自然色 ====================
  {
    id: 'jade',
    index: '06/08',
    name: 'Jade',
    zhName: '青瓷翡翠',
    summary: '纯净浅白底配清冽翡翠绿，明快不发闷',
    group: 'natural',
    surfaceStyle: 'solid',
    texture: 'contour-bands',
    textureLabel: '等高细线',
    stops: ['#F6F9F8', '#D1FAE5', '#34D399', '#047857', '#09110E'],
    ...makeTokens({
      lightBg: '#f7f9f8',
      lightSubtle: '#eef3f1',
      lightBrand: '#047857',
      lightBrandHover: '#065f46',
      lightBrandFg: '#047857',
      lightBrandRgb: '4, 120, 87',
      lightHero: 'linear-gradient(145deg, #0a1814 0%, #0d3b2e 58%, #047857 100%)',
      darkBg: '#090c0b',
      darkSurface: '#111614',
      darkSubtle: '#19211e',
      darkBrand: '#34d399',
      darkBrandHover: '#6ee7b7',
      darkBrandFg: '#6ee7b7',
      darkBrandRgb: '52, 211, 153',
      darkChatUserBg: '#065f46',
      darkHero: 'linear-gradient(145deg, #081410 0%, #0c3327 58%, #047857 100%)',
    }),
  },
  {
    id: 'amber',
    index: '07/08',
    name: 'Amber',
    zhName: '暖珀流金',
    summary: '温润纸白与深暖炭底，适合长时间阅读与对话',
    group: 'natural',
    surfaceStyle: 'solid',
    texture: 'film-grain',
    textureLabel: '暖纸微粒',
    stops: ['#FAF9F6', '#FEF3C7', '#F59E0B', '#B45309', '#120E0A'],
    ...makeTokens({
      lightBg: '#faf9f6',
      lightSubtle: '#f2efe9',
      lightBrand: '#b45309',
      lightBrandHover: '#92400e',
      lightBrandFg: '#b45309',
      lightBrandRgb: '180, 83, 9',
      lightHero: 'linear-gradient(145deg, #1c130b 0%, #5c2e0e 58%, #b45309 100%)',
      darkBg: '#0c0b09',
      darkSurface: '#151310',
      darkSubtle: '#1f1c17',
      darkBrand: '#f59e0b',
      darkBrandHover: '#fbbf24',
      darkBrandFg: '#fcd34d',
      darkBrandRgb: '245, 158, 11',
      darkChatUserBg: '#92400e',
      darkHero: 'linear-gradient(145deg, #17110a 0%, #4d270c 58%, #92400e 100%)',
    }),
  },
  {
    id: 'rose',
    index: '08/08',
    name: 'Rose',
    zhName: '绯樱暗墨',
    summary: '中性微冷灰底点缀高质感玫红，利落有锋芒',
    group: 'natural',
    surfaceStyle: 'solid',
    texture: 'hex-dots',
    textureLabel: '微网点阵',
    stops: ['#F9F7F8', '#FFE4E6', '#FB7185', '#BE123C', '#120A0D'],
    ...makeTokens({
      lightBg: '#f9f7f8',
      lightSubtle: '#f2eef0',
      lightBrand: '#be123c',
      lightBrandHover: '#9f1239',
      lightBrandFg: '#be123c',
      lightBrandRgb: '190, 18, 60',
      lightHero: 'linear-gradient(145deg, #1c0b11 0%, #6b132a 58%, #be123c 100%)',
      darkBg: '#0c0a0c',
      darkSurface: '#151115',
      darkSubtle: '#20191f',
      darkBrand: '#fb7185',
      darkBrandHover: '#fda4af',
      darkBrandFg: '#fda4af',
      darkBrandRgb: '251, 113, 133',
      darkChatUserBg: '#9f1239',
      darkHero: 'linear-gradient(145deg, #19090e 0%, #5c1125 58%, #9f1239 100%)',
    }),
  },
];

const PALETTE_BY_ID = new Map<string, PalettePreset>(PALETTES.map((p) => [p.id, p]));

export function getPaletteById(id: string | null | undefined): PalettePreset {
  if (id && PALETTE_BY_ID.has(id)) return PALETTE_BY_ID.get(id)!;
  return PALETTE_BY_ID.get(DEFAULT_PALETTE_ID)!;
}

export function loadSavedPaletteId(): string {
  try {
    const saved = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    if (saved && PALETTE_BY_ID.has(saved)) return saved;
  } catch {
    /* ignore */
  }
  return DEFAULT_PALETTE_ID;
}

export function loadSavedTextureMode(): TextureMode {
  try {
    const saved = window.localStorage.getItem(TEXTURE_STORAGE_KEY);
    if (saved === 'subtle' || saved === 'rich' || saved === 'off') return saved;
  } catch {
    /* ignore */
  }
  return DEFAULT_TEXTURE_MODE;
}

export function applyTextureModeToDocument(mode: TextureMode, persist = true): TextureMode {
  const root = document.documentElement;
  root.setAttribute('data-texture-mode', mode);
  if (persist) {
    try {
      window.localStorage.setItem(TEXTURE_STORAGE_KEY, mode);
    } catch {
      /* ignore */
    }
  }
  return mode;
}

let themeSwitchTimer: number | undefined;

export function applyPaletteToDocument(
  paletteId: string,
  theme: 'light' | 'dark',
  persist = true,
  animate = false,
): PalettePreset {
  const preset = getPaletteById(paletteId);
  const tokens = theme === 'dark' ? preset.dark : preset.light;
  const root = document.documentElement;
  if (animate && typeof window !== 'undefined') {
    root.classList.add('kenshio-theme-switching');
    if (themeSwitchTimer) window.clearTimeout(themeSwitchTimer);
    themeSwitchTimer = window.setTimeout(() => {
      root.classList.remove('kenshio-theme-switching');
    }, 240);
  }
  root.setAttribute('data-palette', preset.id);
  root.setAttribute('data-surface', preset.surfaceStyle);
  root.setAttribute('data-texture', preset.texture);
  root.style.setProperty('--coss-bg', tokens.bg);
  root.style.setProperty('--coss-surface', tokens.surface);
  root.style.setProperty('--coss-surface-subtle', tokens.surfaceSubtle);
  root.style.setProperty('--coss-surface-hover', tokens.surfaceHover);
  root.style.setProperty('--coss-input-bg', tokens.inputBg);
  root.style.setProperty('--coss-text', tokens.text);
  root.style.setProperty('--coss-muted', tokens.muted);
  root.style.setProperty('--coss-border', tokens.border);
  root.style.setProperty('--coss-border-strong', tokens.borderStrong);
  root.style.setProperty('--coss-brand', tokens.brand);
  root.style.setProperty('--coss-brand-hover', tokens.brandHover);
  root.style.setProperty('--coss-brand-fg', tokens.brandFg);
  root.style.setProperty('--coss-brand-btn-fg', tokens.brandBtnFg);
  root.style.setProperty('--coss-brand-soft', tokens.brandSoft);
  root.style.setProperty('--coss-brand-border', tokens.brandBorder);
  root.style.setProperty('--coss-ring', tokens.ring);
  root.style.setProperty('--coss-chat-user-bg', tokens.chatUserBg);
  root.style.setProperty('--coss-chat-user-fg', tokens.chatUserFg);
  root.style.setProperty('--coss-chat-ai-bg', tokens.chatAiBg);
  root.style.setProperty('--coss-chat-ai-border', tokens.chatAiBorder);
  root.style.setProperty('--kenshio-hero-bg', tokens.heroBg);
  root.style.setProperty('--kenshio-banner-bg', tokens.bannerBg);
  root.style.setProperty('--kenshio-bg-wash', tokens.bgWash);
  root.style.setProperty('--kenshio-texture-ink', tokens.textureInk);
  if (persist) {
    try {
      window.localStorage.setItem(PALETTE_STORAGE_KEY, preset.id);
    } catch {
      /* ignore */
    }
  }
  return preset;
}
