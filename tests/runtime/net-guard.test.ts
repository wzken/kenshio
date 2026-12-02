import { describe, expect, it } from 'vitest';
import { isIpLiteral, isPrivateAddress, privateIPv4, privateIPv6 } from '../../src/runtime/net-guard.ts';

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
      expect(isPrivateAddress(host), host).toBe(false);
    }
  });
});
