/** Studio 双模式色板。语义状态色独立于配色，预览不写入浏览器偏好。 */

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
  stops?: readonly [string, string, string, string, string];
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

// 固定原有石墨色值，不让彩色主题的调色规则改变默认外观。
const graphite: PalettePreset = {
  id: 'graphite', index: '01/08', name: 'Graphite', zhName: '极简石墨',
  summary: '纯净黑白灰底板与高对比反色主按钮，零视觉噪音',
  group: 'studio', surfaceStyle: 'solid', texture: 'film-grain', textureLabel: '细微颗粒',
  stops: ['#F7F8FA', '#D4D7DF', '#5C6470', '#1B1E26', '#0A0B0E'],
  light: {
    bg: '#f7f8fa', surface: '#ffffff', surfaceSubtle: '#eff1f5', surfaceHover: '#e8eaef', inputBg: '#ffffff',
    text: '#111318', muted: '#5c6470', border: 'rgba(15, 23, 42, 0.08)', borderStrong: 'rgba(15, 23, 42, 0.15)',
    brand: '#18181b', brandHover: '#27272a', brandFg: '#18181b', brandBtnFg: '#ffffff',
    brandSoft: 'rgba(24, 24, 27, 0.08)', brandBorder: 'rgba(24, 24, 27, 0.22)', ring: 'rgba(24, 24, 27, 0.24)',
    chatUserBg: '#18181b', chatUserFg: '#ffffff', chatAiBg: '#ffffff', chatAiBorder: 'rgba(15, 23, 42, 0.09)',
    heroBg: 'linear-gradient(145deg, #111318 0%, #1d2028 58%, #2a2f3a 100%)',
    bannerBg: 'linear-gradient(145deg, #111318 0%, #1d2028 58%, #2a2f3a 100%)',
    bgWash: 'none', textureInk: 'rgba(15, 23, 42, 0.045)',
  },
  dark: {
    bg: '#090a0d', surface: '#111318', surfaceSubtle: '#191c24', surfaceHover: '#25272f', inputBg: '#0d0f13',
    text: '#f3f4f6', muted: '#949ba8', border: 'rgba(255, 255, 255, 0.08)', borderStrong: 'rgba(255, 255, 255, 0.16)',
    brand: '#e4e4e7', brandHover: '#ffffff', brandFg: '#f4f4f5', brandBtnFg: '#090a0d',
    brandSoft: 'rgba(228, 228, 231, 0.14)', brandBorder: 'rgba(228, 228, 231, 0.30)', ring: 'rgba(228, 228, 231, 0.30)',
    chatUserBg: '#262934', chatUserFg: '#ffffff', chatAiBg: '#111318', chatAiBorder: 'rgba(255, 255, 255, 0.08)',
    heroBg: 'linear-gradient(145deg, #11131a 0%, #191d27 58%, #242938 100%)',
    bannerBg: 'linear-gradient(145deg, #11131a 0%, #191d27 58%, #242938 100%)',
    bgWash: 'none', textureInk: 'rgba(255, 255, 255, 0.055)',
  },
};

// 每套分别确定纸张、墨色和强调色；交互反馈从同一模式的色阶得到。
type Tone = Pick<PaletteModeTokens, 'bg' | 'surface' | 'surfaceSubtle' | 'text' | 'muted' | 'brand' | 'brandFg' | 'brandSoft' | 'chatUserBg'>;
type ColorSpec = Omit<PalettePreset, 'light' | 'dark' | 'surfaceStyle' | 'stops'> & {
  light: Tone;
  dark: Tone;
  glow?: [string, string];
};

function colorPreset({ light, dark, glow, ...meta }: ColorSpec): PalettePreset {
  function mode(tone: Tone, night: boolean): PaletteModeTokens {
    const { bg, surface, surfaceSubtle, text, brand, brandSoft, brandFg, chatUserBg } = tone;
    const brandHover = mixHex(brand, text, night ? 0.21 : 0.17);
    const border = mixHex(surface, text, night ? 0.13 : 0.12);
    const heroBg = `linear-gradient(125deg, ${dark.bg}, ${dark.chatUserBg} 60%, ${light.brandFg})`;
    const bgWash = glow ? [
      `radial-gradient(ellipse 63% 53% at 84% 0%, ${glow[0]}${night ? '35' : '21'}, transparent 83%)`,
      `radial-gradient(ellipse 49% 70% at 0% 96%, ${glow[1]}${night ? '2e' : '24'}, transparent 80%)`,
    ].join(', ') : 'none';
    return {
      ...tone, surfaceHover: mixHex(surfaceSubtle, brand, night ? 0.09 : 0.06),
      inputBg: night ? mixHex(bg, surface, 0.46) : mixHex(surface, '#ffffff', 0.62),
      border, borderStrong: mixHex(surface, text, night ? 0.26 : 0.24),
      brandHover, brandBtnFg: pickForeground(brand, brandHover),
      brandBorder: mixHex(brandSoft, brand, 0.46), ring: mixHex(brandFg, brand, 0.8),
      chatUserFg: pickForeground(chatUserBg, chatUserBg), chatAiBg: surfaceSubtle, chatAiBorder: border,
      heroBg, bannerBg: heroBg, bgWash, textureInk: `${brandFg}${night ? '17' : '11'}`,
    };
  }
  return {
    ...meta, surfaceStyle: glow ? 'glass' : 'solid',
    light: mode(light, false), dark: mode(dark, true),
  };
}

export const PALETTES: readonly PalettePreset[] = [
  graphite,
  colorPreset({
    id: 'cobalt', index: '02/08', name: 'Blueprint', zhName: '深海蓝图', group: 'studio',
    summary: '雾蓝纸面，群青与深海军蓝', texture: 'led-matrix', textureLabel: '蓝图点阵',
    light: {
      bg: '#e6eef9', surface: '#fbfdff', surfaceSubtle: '#edf3fb', text: '#142640', muted: '#445a74',
      brand: '#174fc4', brandFg: '#103f9c', brandSoft: '#d4e5ff', chatUserBg: '#214eb0',
    },
    dark: {
      bg: '#091323', surface: '#111f34', surfaceSubtle: '#1b2c46', text: '#edf5ff', muted: '#b5c8e0',
      brand: '#80afff', brandFg: '#a8caff', brandSoft: '#203e6e', chatUserBg: '#234e9f',
    },
  }),
  colorPreset({
    id: 'indigo', index: '03/08', name: 'Iris', zhName: '暮色鸢尾', group: 'studio',
    summary: '藤紫薄雾，搭配深色葡萄墨', texture: 'hex-dots', textureLabel: '细密网点',
    light: {
      bg: '#eeeaf8', surface: '#fdfcff', surfaceSubtle: '#f3effa', text: '#2a2040', muted: '#5d5176',
      brand: '#6741b2', brandFg: '#512d93', brandSoft: '#e6dcfc', chatUserBg: '#5d418f',
    },
    dark: {
      bg: '#161124', surface: '#221c33', surfaceSubtle: '#302742', text: '#f7f2ff', muted: '#c6badc',
      brand: '#c1a3ff', brandFg: '#d8c5ff', brandSoft: '#463564', chatUserBg: '#564181',
    },
  }),
  colorPreset({
    id: 'glass-night', index: '04/08', name: 'Afterglow', zhName: '霓虹夜航', group: 'glass',
    summary: '莓紫与电蓝交叠的夜景玻璃', texture: 'fluted-glass', textureLabel: '长虹玻璃', glow: ['#e749b7', '#536bff'],
    light: {
      bg: '#f2e9f4', surface: '#fffaff', surfaceSubtle: '#f6edf8', text: '#301d36', muted: '#654e6e',
      brand: '#a02279', brandFg: '#81195f', brandSoft: '#fad6ed', chatUserBg: '#793575',
    },
    dark: {
      bg: '#120f22', surface: '#23192e', surfaceSubtle: '#322440', text: '#fff2fd', muted: '#d7bcdc',
      brand: '#ff8dd2', brandFg: '#ffb6e5', brandSoft: '#57264c', chatUserBg: '#783263',
    },
  }),
  colorPreset({
    id: 'aurora-mist', index: '05/08', name: 'Lagoon', zhName: '冰湖极光', group: 'glass',
    summary: '青碧湖水与薄荷绿的折光', texture: 'wave-lines', textureLabel: '微光水纹', glow: ['#2487ed', '#14d7b3'],
    light: {
      bg: '#e1f2f3', surface: '#f9fefe', surfaceSubtle: '#e8f6f6', text: '#102e38', muted: '#395c65',
      brand: '#006e78', brandFg: '#00555f', brandSoft: '#c2edec', chatUserBg: '#096675',
    },
    dark: {
      bg: '#071a22', surface: '#102930', surfaceSubtle: '#19393e', text: '#ebfffd', muted: '#acd2d5',
      brand: '#59e1cf', brandFg: '#8af4e6', brandSoft: '#134b50', chatUserBg: '#125662',
    },
  }),
  colorPreset({
    id: 'jade', index: '06/08', name: 'Woodland', zhName: '苔庭松影', group: 'natural',
    summary: '鼠尾草绿，衬以苔藓与松针色', texture: 'contour-bands', textureLabel: '山林等高线',
    light: {
      bg: '#e7efe2', surface: '#fbfdf8', surfaceSubtle: '#eff4ea', text: '#1c3023', muted: '#475f4b',
      brand: '#35683e', brandFg: '#245531', brandSoft: '#d4e9cc', chatUserBg: '#385e3b',
    },
    dark: {
      bg: '#101b14', surface: '#1a2a20', surfaceSubtle: '#27392b', text: '#f0f9ec', muted: '#bfd3bb',
      brand: '#a4d893', brandFg: '#bcebab', brandSoft: '#354e32', chatUserBg: '#355c3c',
    },
  }),
  colorPreset({
    id: 'amber', index: '07/08', name: 'Letterpress', zhName: '琥珀手札', group: 'natural',
    summary: '奶油纸与咖啡墨，点缀蜂蜜金', texture: 'film-grain', textureLabel: '暖纸微粒',
    light: {
      bg: '#f5ecda', surface: '#fffdf6', surfaceSubtle: '#f8f1e3', text: '#392915', muted: '#695337',
      brand: '#94520f', brandFg: '#763e07', brandSoft: '#f9e3b5', chatUserBg: '#805022',
    },
    dark: {
      bg: '#21180f', surface: '#2d2218', surfaceSubtle: '#3b2f21', text: '#fff5df', muted: '#dec8a5',
      brand: '#f8c36f', brandFg: '#ffdb99', brandSoft: '#58401f', chatUserBg: '#764819',
    },
  }),
  colorPreset({
    id: 'rose', index: '08/08', name: 'Terracotta', zhName: '陶土玫瑰', group: 'natural',
    summary: '杏粉陶面，柔和的珊瑚与砖红', texture: 'hex-dots', textureLabel: '陶釉微点',
    light: {
      bg: '#f7e9e3', surface: '#fffaf8', surfaceSubtle: '#fcefeb', text: '#3f2526', muted: '#705052',
      brand: '#a23c36', brandFg: '#862b29', brandSoft: '#fcdad0', chatUserBg: '#96403a',
    },
    dark: {
      bg: '#211417', surface: '#301f22', surfaceSubtle: '#402c2e', text: '#fff1ed', muted: '#debdb8',
      brand: '#ff9d88', brandFg: '#ffc0ac', brandSoft: '#60332f', chatUserBg: '#803d37',
    },
  }),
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
