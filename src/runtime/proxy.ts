import net from 'node:net';
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';

export interface SystemProxyConfig {
  httpProxy?: string;
  noProxy?: readonly string[];
}

interface ProxyState {
  proxy: string;
  noProxy: string[];
  agent?: ProxyAgent;
}

let state: ProxyState = { proxy: '', noProxy: [] };
let activeKey = '';

export function normalizeNoProxy(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item && !item.includes('\0')),
  )];
}

function normalizeHost(raw: string): string {
  const host = raw.trim().toLowerCase().replace(/\.$/, '');
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '';
}

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

function parseIpv6(host: string): bigint | undefined {
  let value = host.toLowerCase().replace(/%.+$/, '');
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    const ipv4 = parseIpv4(value.slice(lastColon + 1));
    if (!ipv4 || lastColon < 0) return undefined;
    value = `${value.slice(0, lastColon + 1)}${((ipv4[0]! << 8) | ipv4[1]!).toString(16)}:${((ipv4[2]! << 8) | ipv4[3]!).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return undefined;
  if (halves.length === 2 && head.length + tail.length >= 8) return undefined;
  const groups = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  if (groups.length !== 8) return undefined;
  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    out = (out << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return out;
}

function cidrMatches(host: string, entry: string): boolean {
  const slash = entry.lastIndexOf('/');
  if (slash <= 0) return false;
  const address = normalizeHost(entry.slice(0, slash));
  const prefix = Number(entry.slice(slash + 1));
  if (!Number.isInteger(prefix)) return false;
  const ipv4 = parseIpv4(host);
  const networkV4 = parseIpv4(address);
  if (ipv4 && networkV4) {
    if (prefix < 0 || prefix > 32) return false;
    const toNumber = (octets: number[]): number =>
      (((octets[0]! << 24) >>> 0) + (octets[1]! << 16) + (octets[2]! << 8) + octets[3]!) >>> 0;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (toNumber(ipv4) & mask) === (toNumber(networkV4) & mask);
  }
  const ipv6 = parseIpv6(host);
  const networkV6 = parseIpv6(address);
  if (ipv6 === undefined || networkV6 === undefined) return false;
  if (prefix < 0 || prefix > 128) return false;
  const mask = prefix === 0 ? 0n : (((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix));
  return (ipv6 & mask) === (networkV6 & mask);
}

function wildcardIpv4Matches(host: string, entry: string): boolean {
  const parts = entry.split('.');
  if (parts.length < 1 || parts.length > 4 || !parts.includes('*')) return false;
  const ipv4 = parseIpv4(host);
  if (!ipv4) return false;
  return parts.every((part, index) => part === '*' || Number(part) === ipv4[index]);
}

interface ParsedNoProxyHost {
  host: string;
  port?: string;
}

function parseNoProxyHost(entry: string): ParsedNoProxyHost | undefined {
  const raw = entry.trim();
  if (!raw) return undefined;
  if (raw.includes('://')) {
    try {
      const url = new URL(raw);
      return { host: normalizeHost(url.hostname), port: effectivePort(url) || undefined };
    } catch {
      return undefined;
    }
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracketed) {
    return { host: normalizeHost(bracketed[1]!), ...(bracketed[2] ? { port: bracketed[2] } : {}) };
  }
  if (raw.includes('/')) return { host: normalizeHost(raw) };
  const colonCount = (raw.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    const [host, port] = raw.split(':');
    if (/^\d+$/.test(port ?? '')) return { host: normalizeHost(host!), port };
  }
  return { host: normalizeHost(raw) };
}

/** NO_PROXY matching: exact/suffix domains, host:port, IPv4/IPv6 literals, CIDR, and 10.* style wildcards. */
export function shouldBypassProxy(rawUrl: string | URL, noProxy: readonly string[]): boolean {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  } catch {
    return false;
  }
  const host = normalizeHost(url.hostname);
  if (!host) return false;
  const port = effectivePort(url);

  for (const rawEntry of noProxy) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry.includes('/')) {
      if (cidrMatches(host, entry)) return true;
      continue;
    }
    if (wildcardIpv4Matches(host, entry)) return true;
    const parsed = parseNoProxyHost(entry);
    if (!parsed) continue;
    if (parsed.port && parsed.port !== port) continue;
    const pattern = parsed.host;
    if (pattern === host) return true;
    if (net.isIP(host) || net.isIP(pattern)) continue;
    const domain = pattern.startsWith('.') ? pattern.slice(1) : pattern;
    if (!domain || domain.includes('*')) continue;
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function validProxyUrl(proxy: string): boolean {
  try {
    const url = new URL(proxy);
    return ['http:', 'https:', 'socks:', 'socks5:'].includes(url.protocol);
  } catch {
    return false;
  }
}

/**
 * Proxy settings are runtime state, not a process-global Node mutation.
 * Only calls that use `systemProxyFetch` traverse the configured proxy.
 */
export function configureSystemProxy(config: SystemProxyConfig): boolean {
  const proxy = typeof config.httpProxy === 'string' ? config.httpProxy.trim() : '';
  const noProxy = normalizeNoProxy(config.noProxy);
  const key = `${proxy}\n${noProxy.join(',')}`;
  if (key === activeKey) return true;

  const previous = state;
  state = { proxy: '', noProxy: [] };
  activeKey = '';
  if (previous.agent) void previous.agent.close().catch(() => {});
  if (!proxy) return true;
  if (!validProxyUrl(proxy)) return false;

  try {
    const agent = new ProxyAgent(proxy);
    state = { proxy, noProxy, agent };
    activeKey = key;
    return true;
  } catch {
    return false;
  }
}

function requestUrl(input: string | URL | Request): string | undefined {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** Default fetch boundary for LLM/research traffic; injected fetch implementations stay untouched. */
export const systemProxyFetch: typeof fetch = async (input, init) => {
  const url = requestUrl(input);
  const agent = state.agent;
  if (!agent || !url || shouldBypassProxy(url, state.noProxy)) {
    return globalThis.fetch(input, init);
  }
  const requestInit = {
    ...(init ?? {}),
    dispatcher: agent as Dispatcher,
  } as RequestInit & { dispatcher: Dispatcher };
  return (undiciFetch as unknown as typeof fetch)(input, requestInit);
};
