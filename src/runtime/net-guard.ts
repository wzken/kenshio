import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * 出网目标地址判定（SSRF 基线）。
 *
 * 唯一实现：`PlatformManager` 的入站媒体校验与 `media-ingest` 的下载器共用，
 * 避免出现"两套私网判定"导致某条路径放松。
 */

export function privateIPv4(address: string): boolean {
  const parts = parseIPv4(address);
  if (!parts) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIPv4(address: string): [number, number, number, number] | undefined {
  const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(address);
  if (!match) return undefined;
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part > 255)) return undefined;
  return parts as [number, number, number, number];
}

function ipv4FromWords(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function parseIPv6Part(part: string, allowIpv4: boolean): number[] | undefined {
  if (!part) return [];
  const tokens = part.split(':');
  const words: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.includes('.')) {
      if (!allowIpv4 || index !== tokens.length - 1) return undefined;
      const ipv4 = parseIPv4(token);
      if (!ipv4) return undefined;
      words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined;
    words.push(Number.parseInt(token, 16));
  }
  return words;
}

function parseIPv6(address: string): number[] | undefined {
  let normalized = address.trim().toLowerCase();
  if (normalized.startsWith('[') || normalized.endsWith(']')) {
    if (!normalized.startsWith('[') || !normalized.endsWith(']')) return undefined;
    normalized = normalized.slice(1, -1);
  }
  const zoneIndex = normalized.indexOf('%');
  if (zoneIndex >= 0) normalized = normalized.slice(0, zoneIndex);
  if (!normalized || normalized.includes(']')) return undefined;

  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  if (halves.length === 1) {
    const words = parseIPv6Part(normalized, true);
    return words?.length === 8 ? words : undefined;
  }

  const left = parseIPv6Part(halves[0]!, false);
  const right = parseIPv6Part(halves[1]!, true);
  if (!left || !right || left.length + right.length >= 8) return undefined;
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

export function privateIPv6(address: string): boolean {
  const words = parseIPv6(address);
  if (!words) return true;
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = words as [
    number, number, number, number, number, number, number, number,
  ];

  if (words.every((word) => word === 0)) return true;
  if (words.slice(0, 7).every((word) => word === 0) && eighth === 1) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xffc0) === 0xfec0) return true;
  if ((first & 0xff00) === 0xff00) return true;

  if (first === 0x0100 && second === 0 && third === 0 && fourth === 0) return true;
  if (first === 0x2001 && (second === 0x0000 || second === 0x0db8 || (second === 0x0002 && third === 0))) return true;
  if (first === 0x2002) return privateIPv4(ipv4FromWords(second, third));

  if (first === 0x0064 && second === 0xff9b) {
    if (third === 0x0001) return true;
    if (third === 0 && fourth === 0 && fifth === 0 && sixth === 0) {
      return privateIPv4(ipv4FromWords(seventh, eighth));
    }
  }

  if (first === 0 && second === 0 && third === 0 && fourth === 0) {
    if (fifth === 0 && sixth === 0) return true;
    if (fifth === 0 && sixth === 0xffff) return privateIPv4(ipv4FromWords(seventh, eighth));
    if (fifth === 0xffff && sixth === 0) return privateIPv4(ipv4FromWords(seventh, eighth));
  }
  return false;
}

function ipVersion(address: string): number {
  if (address.startsWith('[') && address.endsWith(']')) {
    const parsed = isIP(address.slice(1, -1));
    return parsed === 6 ? parsed : 0;
  }
  return isIP(address);
}

export function isIpLiteral(host: string): boolean {
  return ipVersion(host) !== 0;
}

export function isPrivateAddress(address: string): boolean {
  const version = ipVersion(address);
  if (version === 4) return privateIPv4(address);
  if (version === 6) return privateIPv6(address);
  return false;
}

/** 默认 DNS 解析器（测试可注入替身以避开真实网络）。 */
export async function resolveHostAddresses(host: string): Promise<readonly string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address);
}

/** 流式读取响应体；超过上限立即取消 reader，避免 chunked/伪造长度绕过。 */
export async function readResponseBytesBounded(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('响应体上限必须是正整数');
  }
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`响应体超过上限（${declared} > ${maxBytes} bytes）`);
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    signal?.throwIfAborted();
    if (bytes.byteLength > maxBytes) {
      throw new Error(`响应体超过上限（${bytes.byteLength} > ${maxBytes} bytes）`);
    }
    return bytes;
  }

  const reader = res.body.getReader();
  const onAbort = (): void => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`响应体超过上限（${total} > ${maxBytes} bytes）`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
