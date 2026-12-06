/**
 * web/src/lib/palettes.ts — 20 套日式自然氛围色谱（亮色 + 暗黑双模严校 + 程序化微纹理）。
 *
 * 设计约束：
 * 1. 语义状态色（success / warning / danger / info）保持独立，不随主题污染。
 * 2. 亮模式画布极低饱和微染、卡片纯白；暗模式使用带色相深墨底 + 提亮高对比前景。
 * 3. 零运行时重绘开销：切换时只写 CSS 自定义属性与 `data-palette` / `data-texture`。
 */

export type PaletteGroupId = 'tide' | 'forest' | 'mist' | 'ember';

export type PaletteTextureId =
  | 'hatching'
  | 'flow-lines'
  | 'film-grain'
  | 'digits'
  | 'ring-halftone'
  | 'engraving'
  | 'triangle-dots'
  | 'led-matrix'
  | 'hex-dots'
  | 'fluted-glass'
  | 'wave-lines'
  | 'contour-bands'
  | 'ascii'
  | 'braille'
  | 'mezzotint'
  | 'diamond-dots'
  | 'bayer-dither'
  | 'pixel-dither'
  | 'crt-scanlines'
  | 'halftone';

export type TextureMode = 'subtle' | 'rich' | 'off';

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
  group: PaletteGroupId;
  texture: PaletteTextureId;
  textureLabel: string;
  stops: readonly [string, string, string, string, string];
  light: PaletteModeTokens;
  dark: PaletteModeTokens;
}

export const PALETTE_GROUPS: ReadonlyArray<{ id: PaletteGroupId; label: string }> = [
  { id: 'tide', label: '海汐与夜蓝' },
  { id: 'forest', label: '森苔与青野' },
  { id: 'mist', label: '雾雪与暖暮' },
  { id: 'ember', label: '秋枫与绯墨' },
];

export const PALETTE_STORAGE_KEY = 'kenshio_palette';
export const TEXTURE_STORAGE_KEY = 'kenshio_texture_mode';
export const DEFAULT_PALETTE_ID = 'low-tide';
export const DEFAULT_TEXTURE_MODE: TextureMode = 'subtle';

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

function buttonForeground(background: string, hover: string): string {
  const luminances = [relativeLuminance(background), relativeLuminance(hover)];
  const blackContrast = (Math.min(...luminances) + 0.05) / 0.05;
  const whiteContrast = 1.05 / (Math.max(...luminances) + 0.05);
  return blackContrast >= whiteContrast ? '#000000' : '#ffffff';
}

function makeTokens(cfg: {
  lightBg: string;
  lightSubtle: string;
  lightBrand: string;
  lightBrandRgb: string;
  lightHero: string;
  darkBg: string;
  darkSurface: string;
  darkSubtle: string;
  darkBrand: string;
  darkBrandFg: string;
  darkBrandRgb: string;
  darkHero: string;
}): { light: PaletteModeTokens; dark: PaletteModeTokens } {
  const lightText = mixHex('#111418', cfg.lightBrand, 0.22);
  const lightMuted = mixHex('#57606a', cfg.lightBrand, 0.24);
  const lightSurface = mixHex('#ffffff', cfg.lightBg, 0.26);
  const lightHover = mixHex(cfg.lightSubtle, cfg.lightBrand, 0.07);
  const lightBrandHover = mixHex(cfg.lightBrand, '#000000', 0.14);
  const lightBtnFg = buttonForeground(cfg.lightBrand, lightBrandHover);

  const darkText = mixHex('#f2f4f7', cfg.darkBrandFg, 0.18);
  const darkMuted = mixHex('#97a1ad', cfg.darkBrandFg, 0.22);
  const darkInputBg = mixHex(cfg.darkBg, cfg.darkSurface, 0.45);
  const darkHover = mixHex(cfg.darkSubtle, cfg.darkBrand, 0.14);
  const darkBrandHover = mixHex(cfg.darkBrand, '#ffffff', 0.14);
  const darkBtnFg = buttonForeground(cfg.darkBrand, darkBrandHover);
  const darkChatUserBg = mixHex(cfg.darkSubtle, cfg.darkBrand, 0.44);

  return {
    light: {
      bg: cfg.lightBg,
      surface: lightSurface,
      surfaceSubtle: cfg.lightSubtle,
      surfaceHover: lightHover,
      inputBg: '#ffffff',
      text: lightText,
      muted: lightMuted,
      border: `rgba(${cfg.lightBrandRgb}, 0.12)`,
      borderStrong: `rgba(${cfg.lightBrandRgb}, 0.22)`,
      brand: cfg.lightBrand,
      brandHover: lightBrandHover,
      brandFg: cfg.lightBrand,
      brandBtnFg: lightBtnFg,
      brandSoft: `rgba(${cfg.lightBrandRgb}, 0.10)`,
      brandBorder: `rgba(${cfg.lightBrandRgb}, 0.28)`,
      ring: `rgba(${cfg.lightBrandRgb}, 0.26)`,
      chatUserBg: cfg.lightBrand,
      chatUserFg: lightBtnFg,
      chatAiBg: lightSurface,
      chatAiBorder: `rgba(${cfg.lightBrandRgb}, 0.14)`,
      heroBg: cfg.lightHero,
      bannerBg: cfg.lightHero,
      bgWash: `radial-gradient(ellipse 68% 48% at 92% 0%, rgba(${cfg.lightBrandRgb}, 0.11) 0%, transparent 65%), radial-gradient(ellipse 55% 42% at 6% 100%, rgba(${cfg.lightBrandRgb}, 0.08) 0%, transparent 62%)`,
      textureInk: `rgba(${cfg.lightBrandRgb}, 0.09)`,
    },
    dark: {
      bg: cfg.darkBg,
      surface: cfg.darkSurface,
      surfaceSubtle: cfg.darkSubtle,
      surfaceHover: darkHover,
      inputBg: darkInputBg,
      text: darkText,
      muted: darkMuted,
      border: `rgba(${cfg.darkBrandRgb}, 0.14)`,
      borderStrong: `rgba(${cfg.darkBrandRgb}, 0.26)`,
      brand: cfg.darkBrand,
      brandHover: darkBrandHover,
      brandFg: cfg.darkBrandFg,
      brandBtnFg: darkBtnFg,
      brandSoft: `rgba(${cfg.darkBrandRgb}, 0.16)`,
      brandBorder: `rgba(${cfg.darkBrandRgb}, 0.34)`,
      ring: `rgba(${cfg.darkBrandRgb}, 0.32)`,
      chatUserBg: darkChatUserBg,
      chatUserFg: '#f8fafc',
      chatAiBg: cfg.darkSurface,
      chatAiBorder: `rgba(${cfg.darkBrandRgb}, 0.18)`,
      heroBg: cfg.darkHero,
      bannerBg: cfg.darkHero,
      bgWash: `radial-gradient(ellipse 68% 50% at 90% 0%, rgba(${cfg.darkBrandRgb}, 0.16) 0%, transparent 66%), radial-gradient(ellipse 56% 44% at 8% 100%, rgba(${cfg.darkBrandRgb}, 0.10) 0%, transparent 64%)`,
      textureInk: `rgba(${cfg.darkBrandRgb}, 0.14)`,
    },
  };
}

export const PALETTES: readonly PalettePreset[] = [
  // ==================== 1. 海汐与夜蓝 ====================
  {
    id: 'low-tide',
    index: '11/20',
    name: 'Low tide',
    zhName: '退潮 · 汐',
    group: 'tide',
    texture: 'wave-lines',
    textureLabel: '潮汐波纹',
    stops: ['#C8D5C7', '#86B1AC', '#3E787E', '#173C4A', '#0A1A24'],
    ...makeTokens({
      lightBg: '#f3f6f5',
      lightSubtle: '#eaf0ee',
      lightBrand: '#1e5c63',
      lightBrandRgb: '30, 92, 99',
      lightHero: 'linear-gradient(145deg, #0a1a24 0%, #173c4a 52%, #2c646a 100%)',
      darkBg: '#091217',
      darkSurface: '#101d24',
      darkSubtle: '#172933',
      darkBrand: '#4ea3a8',
      darkBrandFg: '#86d1cc',
      darkBrandRgb: '78, 163, 168',
      darkHero: 'linear-gradient(145deg, #0c1f2b 0%, #173c4a 55%, #2b5f66 100%)',
    }),
  },
  {
    id: 'kyoto-dusk',
    index: '04/20',
    name: 'Kyoto dusk',
    zhName: '京都暮',
    group: 'tide',
    texture: 'digits',
    textureLabel: '数字微阵',
    stops: ['#0A1633', '#1E3D6E', '#8294A8', '#E8AE7E', '#E66C27'],
    ...makeTokens({
      lightBg: '#f4f5f8',
      lightSubtle: '#eaeef4',
      lightBrand: '#1e3d6e',
      lightBrandRgb: '30, 61, 110',
      lightHero: 'linear-gradient(145deg, #0a1633 0%, #1e3d6e 58%, #35588c 100%)',
      darkBg: '#080f1f',
      darkSurface: '#101a30',
      darkSubtle: '#172542',
      darkBrand: '#5c88cc',
      darkBrandFg: '#9bc0f5',
      darkBrandRgb: '92, 136, 204',
      darkHero: 'linear-gradient(145deg, #0b1838 0%, #1e3d6e 60%, #4d4563 100%)',
    }),
  },
  {
    id: 'harbor-dawn',
    index: '05/20',
    name: 'Harbor dawn',
    zhName: '港湾破晓',
    group: 'tide',
    texture: 'ring-halftone',
    textureLabel: '环形网点',
    stops: ['#0F1A30', '#263953', '#62687C', '#B28887', '#D9A89E'],
    ...makeTokens({
      lightBg: '#f5f4f6',
      lightSubtle: '#eceaf0',
      lightBrand: '#263953',
      lightBrandRgb: '38, 57, 83',
      lightHero: 'linear-gradient(145deg, #0f1a30 0%, #263953 58%, #4d556e 100%)',
      darkBg: '#0b101c',
      darkSurface: '#131b2b',
      darkSubtle: '#1c263b',
      darkBrand: '#7993b8',
      darkBrandFg: '#b8cce6',
      darkBrandRgb: '121, 147, 184',
      darkHero: 'linear-gradient(145deg, #111e36 0%, #263953 58%, #635362 100%)',
    }),
  },
  {
    id: 'sage-horizon',
    index: '09/20',
    name: 'Sage horizon',
    zhName: '鼠尾草地平线',
    group: 'tide',
    texture: 'hex-dots',
    textureLabel: '六角点阵',
    stops: ['#0E1A31', '#2B4872', '#7C9FC4', '#9DB887', '#6F965B'],
    ...makeTokens({
      lightBg: '#f3f6f7',
      lightSubtle: '#e8eff2',
      lightBrand: '#2b4872',
      lightBrandRgb: '43, 72, 114',
      lightHero: 'linear-gradient(145deg, #0e1a31 0%, #2b4872 55%, #426f73 100%)',
      darkBg: '#09101c',
      darkSurface: '#111b2c',
      darkSubtle: '#19273d',
      darkBrand: '#6893c4',
      darkBrandFg: '#a2c7eb',
      darkBrandRgb: '104, 147, 196',
      darkHero: 'linear-gradient(145deg, #101f3a 0%, #2b4872 56%, #3e695a 100%)',
    }),
  },
  {
    id: 'tottori-dunes',
    index: '15/20',
    name: 'Tottori dunes',
    zhName: '鸟取沙丘',
    group: 'tide',
    texture: 'mezzotint',
    textureLabel: '美柔汀颗粒',
    stops: ['#1A2B4A', '#476285', '#B2B4AF', '#CCA371', '#A9733F'],
    ...makeTokens({
      lightBg: '#f6f5f2',
      lightSubtle: '#eeece6',
      lightBrand: '#2a466b',
      lightBrandRgb: '42, 70, 107',
      lightHero: 'linear-gradient(145deg, #14223b 0%, #2b4569 58%, #5e5a53 100%)',
      darkBg: '#0c121e',
      darkSurface: '#141d2d',
      darkSubtle: '#1d293d',
      darkBrand: '#7194bf',
      darkBrandFg: '#d6b68b',
      darkBrandRgb: '113, 148, 191',
      darkHero: 'linear-gradient(145deg, #162642 0%, #344e70 60%, #735c43 100%)',
    }),
  },

  // ==================== 2. 森苔与青野 ====================
  {
    id: 'kelp-forest',
    index: '10/20',
    name: 'Kelp forest',
    zhName: '海藻林',
    group: 'forest',
    texture: 'fluted-glass',
    textureLabel: '长虹玻璃',
    stops: ['#0B130F', '#15332F', '#51604D', '#A5A36E', '#E3D7A4'],
    ...makeTokens({
      lightBg: '#f4f7f5',
      lightSubtle: '#ebf1ed',
      lightBrand: '#155046',
      lightBrandRgb: '21, 80, 70',
      lightHero: 'linear-gradient(145deg, #0b130f 0%, #15332f 55%, #2d5549 100%)',
      darkBg: '#090f0c',
      darkSurface: '#101a16',
      darkSubtle: '#172620',
      darkBrand: '#3ba38a',
      darkBrandFg: '#8cd9be',
      darkBrandRgb: '59, 163, 138',
      darkHero: 'linear-gradient(145deg, #0d1c16 0%, #15332f 58%, #3c5443 100%)',
    }),
  },
  {
    id: 'moss-light',
    index: '06/20',
    name: 'Moss light',
    zhName: '苔光',
    group: 'forest',
    texture: 'engraving',
    textureLabel: '雕版斜线',
    stops: ['#DFE3D3', '#A6B79C', '#5D765D', '#223225', '#090D0A'],
    ...makeTokens({
      lightBg: '#f4f6f2',
      lightSubtle: '#ebefe7',
      lightBrand: '#2f5937',
      lightBrandRgb: '47, 89, 55',
      lightHero: 'linear-gradient(145deg, #0f1a12 0%, #223225 52%, #3f5e44 100%)',
      darkBg: '#090d0a',
      darkSurface: '#111813',
      darkSubtle: '#19241c',
      darkBrand: '#5ca36c',
      darkBrandFg: '#a6d4ac',
      darkBrandRgb: '92, 163, 108',
      darkHero: 'linear-gradient(145deg, #101d13 0%, #223225 55%, #446348 100%)',
    }),
  },
  {
    id: 'aurora-field',
    index: '08/20',
    name: 'Aurora field',
    zhName: '极光原野',
    group: 'forest',
    texture: 'led-matrix',
    textureLabel: 'LED 矩阵',
    stops: ['#8AAEDB', '#9BC79F', '#487F4B', '#0F271A', '#050807'],
    ...makeTokens({
      lightBg: '#f3f7f4',
      lightSubtle: '#e9f2ec',
      lightBrand: '#1d6b41',
      lightBrandRgb: '29, 107, 65',
      lightHero: 'linear-gradient(145deg, #0a1f14 0%, #15452a 55%, #2f7348 100%)',
      darkBg: '#070e0a',
      darkSurface: '#0f1a14',
      darkSubtle: '#16271d',
      darkBrand: '#3cb371',
      darkBrandFg: '#8fe0ad',
      darkBrandRgb: '60, 179, 113',
      darkHero: 'linear-gradient(145deg, #0c2116 0%, #1a4d30 55%, #37704c 100%)',
    }),
  },
  {
    id: 'yuzu-grove',
    index: '07/20',
    name: 'Yuzu grove',
    zhName: '柚子林',
    group: 'forest',
    texture: 'triangle-dots',
    textureLabel: '三角点纹',
    stops: ['#F3EFD2', '#E9DEA1', '#CFC770', '#99A454', '#586E3B'],
    ...makeTokens({
      lightBg: '#f7f7f1',
      lightSubtle: '#efefe3',
      lightBrand: '#4c6330',
      lightBrandRgb: '76, 99, 48',
      lightHero: 'linear-gradient(145deg, #273318 0%, #44592b 55%, #697d3f 100%)',
      darkBg: '#0e110a',
      darkSurface: '#171c11',
      darkSubtle: '#212918',
      darkBrand: '#99ad53',
      darkBrandFg: '#d6de8c',
      darkBrandRgb: '153, 173, 83',
      darkHero: 'linear-gradient(145deg, #212c14 0%, #3f5228 58%, #6e7d3c 100%)',
    }),
  },

  // ==================== 3. 雾雪与暖暮 ====================
  {
    id: 'moon-haze',
    index: '03/20',
    name: 'Moon haze',
    zhName: '月雾',
    group: 'mist',
    texture: 'film-grain',
    textureLabel: '胶片颗粒',
    stops: ['#3A484E', '#A19D98', '#E2DBC7', '#747883', '#232836'],
    ...makeTokens({
      lightBg: '#f4f5f6',
      lightSubtle: '#ebedf0',
      lightBrand: '#2f3a47',
      lightBrandRgb: '47, 58, 71',
      lightHero: 'linear-gradient(145deg, #1c212c 0%, #323d47 55%, #586069 100%)',
      darkBg: '#0e1117',
      darkSurface: '#161b23',
      darkSubtle: '#1f2631',
      darkBrand: '#9aa7b8',
      darkBrandFg: '#e2dbc7',
      darkBrandRgb: '154, 167, 184',
      darkHero: 'linear-gradient(145deg, #1b202b 0%, #343f48 58%, #5e6163 100%)',
    }),
  },
  {
    id: 'snow-country',
    index: '13/20',
    name: 'Snow country',
    zhName: '雪国',
    group: 'mist',
    texture: 'ascii',
    textureLabel: '字符渐变',
    stops: ['#D6DADF', '#C7CDD4', '#9BA2AC', '#596068', '#252A32'],
    ...makeTokens({
      lightBg: '#f4f5f7',
      lightSubtle: '#eaedf1',
      lightBrand: '#252a32',
      lightBrandRgb: '37, 42, 50',
      lightHero: 'linear-gradient(145deg, #1b1f26 0%, #323944 58%, #596068 100%)',
      darkBg: '#0d0f13',
      darkSurface: '#15181e',
      darkSubtle: '#1e232b',
      darkBrand: '#9ba6b5',
      darkBrandFg: '#dde3eb',
      darkBrandRgb: '155, 166, 181',
      darkHero: 'linear-gradient(145deg, #1b2028 0%, #363d47 60%, #565e69 100%)',
    }),
  },
  {
    id: 'cedar-smoke',
    index: '02/20',
    name: 'Cedar smoke',
    zhName: '雪松烟',
    group: 'mist',
    texture: 'flow-lines',
    textureLabel: '流动等线',
    stops: ['#1E1A17', '#3A312A', '#685850', '#A09487', '#CFC6BA'],
    ...makeTokens({
      lightBg: '#f6f5f3',
      lightSubtle: '#eeebe7',
      lightBrand: '#4a3d34',
      lightBrandRgb: '74, 61, 52',
      lightHero: 'linear-gradient(145deg, #1e1a17 0%, #3a312a 55%, #685850 100%)',
      darkBg: '#100e0c',
      darkSurface: '#1a1613',
      darkSubtle: '#241f1b',
      darkBrand: '#a89685',
      darkBrandFg: '#dbd1c5',
      darkBrandRgb: '168, 150, 133',
      darkHero: 'linear-gradient(145deg, #211c18 0%, #3d332c 58%, #6b5a50 100%)',
    }),
  },
  {
    id: 'fuji-morning',
    index: '12/20',
    name: 'Fuji morning',
    zhName: '富士晨曦',
    group: 'mist',
    texture: 'contour-bands',
    textureLabel: '等高线带',
    stops: ['#F4EAE2', '#ECC8B8', '#C8B7BE', '#7989A7', '#3E5079'],
    ...makeTokens({
      lightBg: '#f6f4f5',
      lightSubtle: '#eeeaed',
      lightBrand: '#3e5079',
      lightBrandRgb: '62, 80, 121',
      lightHero: 'linear-gradient(145deg, #253352 0%, #3e5079 58%, #6d7896 100%)',
      darkBg: '#0d1019',
      darkSurface: '#151a28',
      darkSubtle: '#1e2538',
      darkBrand: '#8095c2',
      darkBrandFg: '#d6c2cc',
      darkBrandRgb: '128, 149, 194',
      darkHero: 'linear-gradient(145deg, #222e4a 0%, #3e5079 58%, #736570 100%)',
    }),
  },
  {
    id: 'lantern-dusk',
    index: '14/20',
    name: 'Lantern dusk',
    zhName: '灯影黄昏',
    group: 'mist',
    texture: 'braille',
    textureLabel: '盲文点阵',
    stops: ['#28344F', '#65637A', '#C1AC9A', '#BD46A3', '#8E939E'],
    ...makeTokens({
      lightBg: '#f5f4f6',
      lightSubtle: '#eceaf0',
      lightBrand: '#3a4668',
      lightBrandRgb: '58, 70, 104',
      lightHero: 'linear-gradient(145deg, #1d273d 0%, #3b4466 55%, #65637a 100%)',
      darkBg: '#0d1018',
      darkSurface: '#161a26',
      darkSubtle: '#202636',
      darkBrand: '#8d92b8',
      darkBrandFg: '#e0c9b4',
      darkBrandRgb: '141, 146, 184',
      darkHero: 'linear-gradient(145deg, #212c45 0%, #4e4d69 58%, #7a6b63 100%)',
    }),
  },
  {
    id: 'indigo-hour',
    index: '01/20',
    name: 'Indigo hour',
    zhName: '靛蓝时刻',
    group: 'mist',
    texture: 'hatching',
    textureLabel: '细密斜纹',
    stops: ['#23284F', '#4B3D6E', '#826897', '#DBA29E', '#F4C99E'],
    ...makeTokens({
      lightBg: '#f5f4f8',
      lightSubtle: '#edeaf4',
      lightBrand: '#43386b',
      lightBrandRgb: '67, 56, 107',
      lightHero: 'linear-gradient(145deg, #1c2042 0%, #4b3d6e 56%, #7d6291 100%)',
      darkBg: '#0d0e1a',
      darkSurface: '#161829',
      darkSubtle: '#20223a',
      darkBrand: '#9380c4',
      darkBrandFg: '#e0b7b2',
      darkBrandRgb: '147, 128, 196',
      darkHero: 'linear-gradient(145deg, #23284f 0%, #4b3d6e 56%, #826280 100%)',
    }),
  },

  // ==================== 4. 秋枫与绯墨 ====================
  {
    id: 'autumn-ridge',
    index: '16/20',
    name: 'Autumn ridge',
    zhName: '秋岭',
    group: 'ember',
    texture: 'diamond-dots',
    textureLabel: '菱形点纹',
    stops: ['#24160F', '#5D2E1C', '#A45631', '#D38D5C', '#EAC89C'],
    ...makeTokens({
      lightBg: '#f7f4f1',
      lightSubtle: '#f0e9e2',
      lightBrand: '#7c3f22',
      lightBrandRgb: '124, 63, 34',
      lightHero: 'linear-gradient(145deg, #24160f 0%, #5d2e1c 55%, #994f2c 100%)',
      darkBg: '#120c09',
      darkSurface: '#1c1410',
      darkSubtle: '#291d17',
      darkBrand: '#cf7d4e',
      darkBrandFg: '#ecc294',
      darkBrandRgb: '207, 125, 78',
      darkHero: 'linear-gradient(145deg, #291810 0%, #5d2e1c 56%, #964e2a 100%)',
    }),
  },
  {
    id: 'persimmon-haze',
    index: '17/20',
    name: 'Persimmon haze',
    zhName: '柿染轻烟',
    group: 'ember',
    texture: 'bayer-dither',
    textureLabel: '拜耳抖动',
    stops: ['#C4CCD3', '#D3BEB8', '#E0A68F', '#E28058', '#D45530'],
    ...makeTokens({
      lightBg: '#f7f4f2',
      lightSubtle: '#f0e9e5',
      lightBrand: '#a64224',
      lightBrandRgb: '166, 66, 36',
      lightHero: 'linear-gradient(145deg, #422017 0%, #8a3a22 55%, #c45432 100%)',
      darkBg: '#130e0c',
      darkSurface: '#1d1613',
      darkSubtle: '#2a201c',
      darkBrand: '#de7854',
      darkBrandFg: '#f2b89e',
      darkBrandRgb: '222, 120, 84',
      darkHero: 'linear-gradient(145deg, #3b1c14 0%, #7d3620 58%, #b84c2c 100%)',
    }),
  },
  {
    id: 'plum-ember',
    index: '18/20',
    name: 'Plum ember',
    zhName: '梅烬',
    group: 'ember',
    texture: 'pixel-dither',
    textureLabel: '像素抖动',
    stops: ['#2A0E16', '#8F302B', '#B8806C', '#8CB8C4', '#DBD3DC'],
    ...makeTokens({
      lightBg: '#f6f4f5',
      lightSubtle: '#efe9eb',
      lightBrand: '#782a2c',
      lightBrandRgb: '120, 42, 44',
      lightHero: 'linear-gradient(145deg, #2a0e16 0%, #6e2629 55%, #8f3e3b 100%)',
      darkBg: '#120a0d',
      darkSurface: '#1c1115',
      darkSubtle: '#28191e',
      darkBrand: '#c46868',
      darkBrandFg: '#8cb8c4',
      darkBrandRgb: '196, 104, 104',
      darkHero: 'linear-gradient(145deg, #2e1018 0%, #73292a 58%, #5b6973 100%)',
    }),
  },
  {
    id: 'shrine-gate',
    index: '19/20',
    name: 'Shrine gate',
    zhName: '朱红鸟居',
    group: 'ember',
    texture: 'crt-scanlines',
    textureLabel: 'CRT 扫描线',
    stops: ['#10121E', '#2D1827', '#7C2D32', '#C57071', '#E2D3CE'],
    ...makeTokens({
      lightBg: '#f6f4f4',
      lightSubtle: '#efeaea',
      lightBrand: '#7c2d32',
      lightBrandRgb: '124, 45, 50',
      lightHero: 'linear-gradient(145deg, #14121f 0%, #3d1c2b 52%, #7c2d32 100%)',
      darkBg: '#0d0c13',
      darkSurface: '#17141e',
      darkSubtle: '#231c2b',
      darkBrand: '#c76166',
      darkBrandFg: '#e8a2a0',
      darkBrandRgb: '199, 97, 102',
      darkHero: 'linear-gradient(145deg, #171324 0%, #471e2d 55%, #823036 100%)',
    }),
  },
  {
    id: 'red-horizon',
    index: '20/20',
    name: 'Red horizon',
    zhName: '绯红地平线',
    group: 'ember',
    texture: 'halftone',
    textureLabel: '半调网点',
    stops: ['#0C080C', '#7A2621', '#D7585E', '#EEB0BD', '#C2C6CD'],
    ...makeTokens({
      lightBg: '#f7f4f5',
      lightSubtle: '#f0eaec',
      lightBrand: '#7a2621',
      lightBrandRgb: '122, 38, 33',
      lightHero: 'linear-gradient(145deg, #170d11 0%, #5c1e1d 55%, #993437 100%)',
      darkBg: '#0f0a0c',
      darkSurface: '#1a1114',
      darkSubtle: '#26191d',
      darkBrand: '#d4686d',
      darkBrandFg: '#f0b6c2',
      darkBrandRgb: '212, 104, 109',
      darkHero: 'linear-gradient(145deg, #1a0e12 0%, #66201f 55%, #a83c40 100%)',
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
