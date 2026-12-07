import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from 'undici';
import { fetchPublicHttp, isIpLiteral, isPrivateAddress, privateIPv4, privateIPv6 } from '../../src/runtime/net-guard.ts';

vi.mock('undici', () => ({
  Agent: vi.fn(function Agent(this: object, opts: unknown) {
    Object.assign(this, { opts, close: () => Promise.resolve() });
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('出网地址判定（SSRF 基线，唯一实现）', () => {
  it('私网/回环/链路本地/组播一律拒绝', () => {
    for (const address of ['0.0.0.0', '10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1', '224.0.0.1', '255.255.255.255']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('公网 IPv4 放行', () => {
    for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34']) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('IPv6 回环/ULA/链路本地/特殊转换前缀拒绝，公网放行', () => {
    for (const address of [
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '::7f00:1',
      '::ffff:127.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '2002:7f00:0001::1',
      '2001::1',
    ]) {
      expect(privateIPv6(address), address).toBe(true);
    }
    for (const address of [
      '2606:4700:4700::1111',
      '2001:4860::8888',
      'fc0::1',
      '::ffff:8.8.8.8',
      '64:ff9b::8.8.8.8',
      '2002:0808:0808::1',
    ]) {
      expect(privateIPv6(address), address).toBe(false);
    }
    expect(privateIPv6('not-an-ip')).toBe(true);
  });

  it('非法 IPv4 视为不安全；isIpLiteral 区分域名与字面量', () => {
    expect(privateIPv4('999.1.1.1')).toBe(true);
    expect(isIpLiteral('127.0.0.1')).toBe(true);
    expect(isIpLiteral('example.com')).toBe(false);
  });

  it('classifies IPv6 URL hostnames and scoped IPv6 literals consistently', () => {
    for (const host of [new URL('http://[::1]/').hostname, 'fe80::1%eth0', '[fe80::1%25eth0]']) {
      expect(isIpLiteral(host), host).toBe(true);
      expect(isPrivateAddress(host), host).toBe(true);
    }
    for (const host of ['[2001:4860::8888]', '2606:4700:4700::1111', '8.8.8.8']) {
      expect(isIpLiteral(host), host).toBe(true);
      expect(isPrivateAddress(host), host).toBe(false);
    }
    for (const host of ['example.com', '[example.com]', '[127.0.0.1]']) {
      expect(isIpLiteral(host), host).toBe(false);
      expect(isPrivateAddress(host), host).toBe(true);
    }
  });
});

describe('public HTTP transport', () => {
  it('gives the connector exactly the vetted addresses and sends the original HTTPS hostname', async () => {
    const resolve = vi.fn().mockResolvedValue(['8.8.8.8', '2606:4700:4700::1111']);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    const url = 'https://api.example.test.:8443/media';
    const response = await fetchPublicHttp(url, {}, { resolve, fetchImpl });
    const dispatcher = vi.mocked(Agent).mock.instances[0]!;
    const connect = vi.mocked(Agent).mock.calls[0]![0]?.connect;
    if (typeof connect !== 'object' || !('lookup' in connect) || !connect.lookup) throw new Error('Missing connector lookup');

    const all = vi.fn();
    connect.lookup('api.example.test.', { all: true }, all);
    expect(all).toHaveBeenCalledExactlyOnceWith(null, [
      { address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 },
    ]);
    const ipv6 = vi.fn();
    connect.lookup('api.example.test.', { family: 6 }, ipv6);
    expect(ipv6).toHaveBeenCalledExactlyOnceWith(null, '2606:4700:4700::1111', 6);
    expect(resolve).toHaveBeenCalledExactlyOnceWith('api.example.test.');
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ redirect: 'error', dispatcher }));
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it.each([[], ['malformed'], ['8.8.8.8', '10.0.0.1']].map((addresses) => ({ addresses })))(
    'rejects unusable DNS answers $addresses before dispatch', async ({ addresses }) => {
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(fetchPublicHttp('https://api.example.test/media', {}, { resolve: async () => addresses, fetchImpl })).rejects.toThrow();
      expect(Agent).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('rejects credentials without a DNS query', async () => {
    const resolve = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchPublicHttp('https://user@api.example.test/media', {}, { resolve, fetchImpl })).rejects.toThrow(/无凭证/);
    expect(resolve).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('times out a stalled resolver and never dispatches its later result', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>();
    const pending = Promise.withResolvers<readonly string[]>();
    const request = fetchPublicHttp('https://api.example.test/media', {}, { resolve: () => pending.promise, fetchImpl });
    const rejected = expect(request).rejects.toThrow(/DNS 查询超时/);
    await vi.advanceTimersByTimeAsync(3_000);
    await rejected;
    pending.resolve(['8.8.8.8']);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
