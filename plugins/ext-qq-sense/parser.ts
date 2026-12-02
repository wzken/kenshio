import type { MessageSegment } from '../../src/contracts.ts';
import { lookupFaceName } from './face-names.ts';

export interface ParsedComponents {
  types: string[];
  items: string[];
}

export interface ParseComponentsOptions {
  /** 原始事件；仅用于 NapCat debug 才能提供的 walletElement 红包标记。 */
  raw?: unknown;
}

/** 真实 QQ 猜拳：1=布、2=剪刀、3=石头（旧实现把 1/3 写反）。 */
const RPS: Record<string, string> = { '1': '布', '2': '剪刀', '3': '石头' };
const DICE_RESULTS = new Set(['1', '2', '3', '4', '5', '6']);
const BASKETBALL_RESULTS: Record<string, string> = {
  '1': '进球',
  '2': '进球',
  '3': '未进球（卡篮筐）',
  '4': '未进球',
  '5': '未进球',
};
const POKE_NAMES: Record<string, string> = {
  '1': '戳一戳',
  '2': '比心',
  '3': '点赞',
  '4': '心碎',
  '5': '666',
  '6': '放大招',
};
const CARD_URL_KEYS = [
  'jumpUrl',
  'jump_url',
  'url',
  'qqdocurl',
  'qqdocUrl',
  'source_url',
  'sourceUrl',
  'web_url',
  'webUrl',
  'link',
  'href',
] as const;
const BVID_RE = /(?<![A-Za-z0-9])BV[0-9A-Za-z]{10}(?![A-Za-z0-9])/;
const MAX_CARD_INPUT = 65_536;
const MAX_SCAN_NODES = 256;

const clip = (value: string, limit = 80): string => (value.length > limit ? `${value.slice(0, limit)}…` : value);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** 只接受字符串、数字等标量；布尔值/Object 一律丢弃，避免把结构体当文本。 */
function scalar(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** QQ 卡片既可能是对象，也可能是最多两层 JSON 字符串。 */
function decodePayload(value: unknown): Record<string, unknown> | undefined {
  let current = value;
  for (let depth = 0; depth < 2; depth += 1) {
    const record = asRecord(current);
    if (record) return record;
    if (typeof current !== 'string' || current.length > MAX_CARD_INPUT) return undefined;
    try {
      current = JSON.parse(current) as unknown;
    } catch {
      return undefined;
    }
  }
  return asRecord(current);
}

/** 人类可读卡片字段只从白名单键与 meta.detail_1/news/contact 等有限层级读取。 */
function cardCandidates(payload: Record<string, unknown>): Record<string, unknown>[] {
  const candidates = [payload];
  const meta = asRecord(payload.meta);
  if (meta) {
    for (const item of Object.values(meta).slice(0, 8)) {
      const record = asRecord(item);
      if (record) candidates.push(record);
    }
  }
  return candidates;
}

function containsRedMarker(payload: Record<string, unknown>): boolean {
  const pending: unknown[] = [payload];
  let scanned = 0;
  while (pending.length > 0 && scanned < MAX_SCAN_NODES) {
    const current = pending.pop();
    scanned += 1;
    const record = asRecord(current);
    if (record) {
      for (const [key, value] of Object.entries(record)) {
        const lowered = key.toLowerCase();
        if (
          lowered.includes('redpacket')
          || lowered.includes('red_packet')
          || lowered.includes('redpack')
          || lowered.includes('wallet')
        ) {
          return true;
        }
        pending.push(value);
      }
      continue;
    }
    if (Array.isArray(current)) {
      pending.push(...current.slice(0, 32));
      continue;
    }
    if (typeof current === 'string') {
      const text = current.slice(0, 300).toLowerCase();
      if (text.includes('红包') || text.includes('redpacket') || text.includes('red_packet') || text.includes('wallet')) {
        return true;
      }
    }
  }
  return false;
}

function displayUrl(value: unknown): string {
  const text = scalar(value);
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    if (!host) return '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function firstUrl(payload: Record<string, unknown>): string {
  for (const candidate of cardCandidates(payload)) {
    for (const key of CARD_URL_KEYS) {
      const url = displayUrl(candidate[key]);
      if (url) return url;
    }
  }
  return '';
}

function extractBvid(value: string): string {
  if (!value) return '';
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (
      host !== 'b23.tv'
      && host !== 'bilibili.com'
      && !host.endsWith('.bilibili.com')
    ) {
      return '';
    }
  } catch {
    return '';
  }
  const match = BVID_RE.exec(value);
  return match ? match[0] : '';
}

interface ContactCard {
  label: string;
  id: string;
  name: string;
}

function describeContact(payload: Record<string, unknown>): ContactCard | undefined {
  if (scalar(payload.app) !== 'com.tencent.contact.lua' || scalar(payload.view) !== 'contact') return undefined;
  const meta = asRecord(payload.meta);
  if (!meta) return undefined;
  for (const item of Object.values(meta).slice(0, 8)) {
    const record = asRecord(item);
    if (!record) continue;
    let cardType = '';
    let contactId = scalar(record.contact);
    const jumpUrl = scalar(record.jumpUrl);
    if (jumpUrl) {
      try {
        const parsed = new URL(jumpUrl);
        if (parsed.protocol === 'mqqapi:' && parsed.hostname === 'card' && parsed.pathname === '/show_pslcard') {
          cardType = scalar(parsed.searchParams.get('card_type'));
          const linkedId = scalar(parsed.searchParams.get('uin'));
          if (linkedId) contactId = linkedId;
        }
      } catch {
        // 非法跳转链接不提供名片身份线索。
      }
    }
    const tag = scalar(record.tag);
    if (!cardType) {
      if (tag === '群名片') cardType = 'group';
      else if (tag === 'QQ号' || tag === '联系人名片') cardType = 'person';
    }
    if ((cardType === 'group' || cardType === 'person') && /^\d{1,20}$/.test(contactId)) {
      const label = cardType === 'group' ? 'QQ群名片' : 'QQ联系人名片';
      return { label, id: contactId, name: scalar(record.nickname) };
    }
  }
  return undefined;
}

function cardSummary(payload: Record<string, unknown>, fallback: string, joiner: string): string {
  const parts: string[] = [];
  const push = (value: string): void => {
    if (value && !parts.includes(value) && parts.length < 4) parts.push(value);
  };
  const candidates = cardCandidates(payload);
  for (const key of ['title', 'desc', 'summary', 'content', 'name', 'prompt'] as const) {
    for (const candidate of candidates) {
      const value = scalar(candidate[key]);
      if (value) {
        push(value);
        break;
      }
    }
  }
  const url = firstUrl(payload);
  if (url) push(url);
  return parts.length > 0 ? parts.join(joiner) : fallback;
}

function describeCard(raw: unknown, kind: 'json' | 'miniapp'): { type: string; text: string } {
  const payload = decodePayload(raw);
  const fallback = typeof raw === 'string'
    ? clip(raw.replace(/\s+/g, ' '))
    : (kind === 'json' ? 'JSON卡片' : '小程序卡片');
  if (!payload) {
    return {
      type: kind,
      text: `[QQ${kind === 'json' ? '卡片' : '小程序'}:${fallback}]`,
    };
  }
  const redPacket = containsRedMarker(payload);
  const contact = describeContact(payload);
  if (contact && !redPacket) {
    const name = contact.name ? `${contact.name} ` : '';
    const idLabel = contact.label === 'QQ群名片' ? '群号' : 'qq';
    return { type: 'contact', text: `[${contact.label}:${name}${idLabel}=${contact.id}]` };
  }
  const summary = cardSummary(payload, fallback, kind === 'json' ? ' | ' : ' ');
  const bvid = extractBvid(firstUrl(payload));
  const suffix = bvid ? ` BVID=${bvid}` : '';
  if (redPacket) return { type: 'red_packet', text: `[QQ红包:${summary}${suffix}]` };
  return {
    type: kind,
    text: kind === 'json' ? `[QQ卡片:${summary}${suffix}]` : `[QQ小程序:${summary}${suffix}]`,
  };
}

function describeXml(raw: unknown): { type: string; text: string } {
  const str = typeof raw === 'string' ? raw : '';
  const brief = str.match(/brief=["']([^"']+)["']/i)?.[1]
    ?? str.match(/<title>([^<]+)<\/title>/i)?.[1]
    ?? str.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const url = str.match(/(?:url|jumpUrl)=["'](https?:\/\/[^"']+)["']/i)?.[1];
  const shownUrl = displayUrl(url);
  const bvid = extractBvid(shownUrl);
  const suffix = [shownUrl, bvid ? `BVID=${bvid}` : ''].filter(Boolean).join(' | ');
  const summary = clip(`${brief || 'XML卡片'}${suffix ? ` | ${suffix}` : ''}`);
  return /红包/.test(str) || /qqwallet/i.test(str)
    ? { type: 'red_packet', text: `[QQ红包:${summary}]` }
    : { type: 'xml', text: `[QQ卡片:${summary}]` };
}

/** NapCat 4.18.19 debug raw 中的 walletElement / NT msgType=10 才是真红包。 */
export function hasWalletElement(raw: unknown): boolean {
  const pending: unknown[] = [raw];
  const seen = new WeakSet<object>();
  let scanned = 0;
  while (pending.length > 0 && scanned < MAX_SCAN_NODES) {
    const current = pending.pop();
    scanned += 1;
    const record = asRecord(current);
    if (record) {
      if (seen.has(record)) continue;
      seen.add(record);
      for (const [key, value] of Object.entries(record)) {
        const lowered = key.toLowerCase();
        const scalarValue = scalar(value);
        if (lowered === 'walletelement' && value !== undefined && value !== null) return true;
        if (lowered === 'msgtype' && (scalarValue === '10' || value === 10)) return true;
        if (lowered === 'elementtype' && (scalarValue === '9' || value === 9)) return true;
        if (lowered === 'subelementtype' && (scalarValue === '16' || value === 16)) return true;
        if (lowered === 'busiid' && ['81', '2602'].includes(scalarValue)) return true;
        if (typeof value === 'object' && value !== null) pending.push(value);
      }
      continue;
    }
    if (Array.isArray(current)) pending.push(...current.slice(0, 32));
  }
  return false;
}

function describeRandomFace(data: Record<string, unknown>, id: string): { type: string; text: string } | undefined {
  if (id !== '114' && id !== '358' && id !== '359') return undefined;
  const raw = asRecord(data.raw);
  const faceType = scalar(raw?.faceType);
  if (id === '114' && (faceType === '1' || faceType === '2')) return undefined;
  const result = scalar(data.resultId) || scalar(data.result_id) || (id === '114' ? scalar(raw?.resultId) : '');
  if (!result) return undefined;
  if (id === '358') {
    const text = DICE_RESULTS.has(result) ? `[QQ骰子:点数${result}]` : '[QQ骰子:结果未知]';
    return { type: 'dice', text };
  }
  if (id === '359') {
    return { type: 'rps', text: `[QQ猜拳:${RPS[result] ?? '结果未知'}]` };
  }
  return { type: 'basketball', text: `[QQ篮球:${BASKETBALL_RESULTS[result] ?? '结果未知'}]` };
}

function faceName(data: Record<string, unknown>, id: string): string {
  const raw = asRecord(data.raw);
  return scalar(data.text)
    || scalar(data.name)
    || scalar(raw?.faceText).replace(/^\//, '')
    || lookupFaceName(id)
    || `#${id}`;
}

export function parseComponents(
  segments?: MessageSegment[],
  options: ParseComponentsOptions = {},
): ParsedComponents {
  const types = new Set<string>();
  const items: string[] = [];
  let hasRedPacket = false;
  const push = (type: string, text: string): void => {
    if (type === 'red_packet') hasRedPacket = true;
    types.add(type);
    items.push(text);
  };
  for (const seg of segments ?? []) {
    const data = seg.data ?? {};
    switch (seg.type) {
      case 'face': {
        const id = scalar(data.id);
        const random = describeRandomFace(data, id);
        if (random) push(random.type, random.text);
        else push('face', `[QQ表情:${faceName(data, id)}(id=${id})]`);
        break;
      }
      case 'mface': {
        const summary = scalar(data.summary) || scalar(data.emoji_id) || '商城表情';
        push('mface', `[QQ商城表情:${summary}]`);
        break;
      }
      case 'dice': push('dice', `[QQ骰子:点数${scalar(data.result) || '?'}]`); break;
      case 'rps': {
        const value = scalar(data.result);
        push('rps', `[QQ猜拳:${RPS[value] ?? (value || '?')}]`);
        break;
      }
      case 'basketball': push('basketball', `[QQ篮球:${scalar(data.result) || '?'}]`); break;
      case 'poke': {
        const pokeName = scalar(data.name) || POKE_NAMES[scalar(data.type)] || scalar(data.type) || '戳一戳';
        push('poke', `[QQ互动表情:${pokeName}]`);
        break;
      }
      case 'forward': push('forward', `[QQ合并转发:res_id=${scalar(data.id) || scalar(data.res_id)}]`); break;
      case 'json': {
        const card = describeCard(data.data ?? data, 'json');
        push(card.type, card.text);
        break;
      }
      case 'xml': {
        const card = describeXml(data.data ?? data);
        push(card.type, card.text);
        break;
      }
      case 'red_packet': case 'redbag': case 'wallet':
        push('red_packet', `[QQ红包:${scalar(data.title) || scalar(data.text) || '红包'}]`);
        break;
      case 'music': {
        const title = scalar(data.title) || scalar(data.name) || scalar(data.id) || '音乐';
        push('music', `[QQ音乐:${title}${data.id ? ` id=${scalar(data.id)}` : ''}]`);
        break;
      }
      case 'location': {
        const title = scalar(data.title) || scalar(data.name) || '位置';
        push('location', `[QQ位置:${title}${data.lat !== undefined ? ` ${scalar(data.lat)},${scalar(data.lon)}` : ''}]`);
        break;
      }
      case 'contact': {
        const name = scalar(data.name) || scalar(data.nickname) || '联系人';
        const qq = scalar(data.qq) || scalar(data.id);
        push('contact', `[QQ名片:${name}${qq ? ` qq=${qq}` : ''}]`);
        break;
      }
      case 'miniapp': {
        const card = describeCard(data.data ?? data, 'miniapp');
        push(card.type, card.text);
        break;
      }
      case 'flash_transfer': case 'flashtransfer': {
        const name = scalar(data.name) || scalar(data.file_name) || scalar(data.file);
        push('flash_transfer', `[QQ闪传:${name || '文件'}]`);
        break;
      }
      case 'online_file': case 'onlinefile': {
        const name = scalar(data.fileName) || scalar(data.name) || scalar(data.file_name) || scalar(data.file);
        const label = data.isDir === true ? '在线文件夹' : '在线文件';
        push('online_file', `[QQ${label}:${name || '文件'}]`);
        break;
      }
      case 'share': push('share', `[QQ分享:${scalar(data.title) || scalar(data.url) || '链接'}]`); break;
      case 'record': push('voice', `[QQ语音${data.file ? `:${clip(scalar(data.file), 60)}` : ''}]`); break;
      case 'video': push('video', '[QQ视频]'); break;
      case 'file': {
        const name = scalar(data.name) || scalar(data.file_name) || scalar(data.file);
        push('file', `[QQ文件:${name || '文件'}]`);
        break;
      }
      default:
        break;
    }
  }
  if (!hasRedPacket && options.raw !== undefined && hasWalletElement(options.raw)) {
    push('red_packet', '[QQ红包:检测到QQ红包消息]');
  }
  return { types: [...types], items };
}
