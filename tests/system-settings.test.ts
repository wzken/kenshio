import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword, readSystemSettings, verifyPasswordHash } from '../src/plugins/webui/system-settings.ts';

/**
 * 口令哈希：格式升级为 `scrypt:<N>:<salt>:<hash>` 后必须同时满足
 * 1. 新旧格式都能验证（旧的三段式按历史默认 N=16384 处理，不能静默失效）；
 * 2. 成本值被写进字符串，验证按串里的 N 还原（测试环境降成本不会污染生产）；
 * 3. 错误口令/畸形串一律拒绝。
 */
describe('webui password hashing', () => {
  it('round-trips with an explicit cost and records it in the string', () => {
    const stored = hashPassword('correct horse', 'fixedsalt', 1024);
    expect(stored.startsWith('scrypt:1024:fixedsalt:')).toBe(true);
    expect(verifyPasswordHash('correct horse', stored)).toBe(true);
    expect(verifyPasswordHash('wrong horse', stored)).toBe(false);
  });

  it('still verifies legacy 3-part hashes produced with the default cost', () => {
    // 模拟旧版本写入的格式：scrypt:<salt>:<hash>（默认 N=16384）
    const legacy = hashPassword('legacy-pass', 'oldsalt', 16_384);
    const parts = legacy.split(':');
    const downgraded = `scrypt:${parts[2]}:${parts[3]}`;
    expect(verifyPasswordHash('legacy-pass', downgraded)).toBe(true);
    expect(verifyPasswordHash('nope', downgraded)).toBe(false);
  });

  it('rejects malformed or out-of-range stored values', () => {
    expect(verifyPasswordHash('x', 'plain')).toBe(false);
    expect(verifyPasswordHash('x', 'scrypt:1024:salt')).toBe(false);
    expect(verifyPasswordHash('x', 'scrypt:notanumber:salt:abcd')).toBe(false);
    // 成本过低（<1024）或高到会打爆内存都要拒绝，避免被注入弱哈希/拒绝服务
    expect(verifyPasswordHash('x', `scrypt:8:salt:${'0'.repeat(64)}`)).toBe(false);
    expect(verifyPasswordHash('x', `scrypt:99999999:salt:${'0'.repeat(64)}`)).toBe(false);
  });

  it('produces different hashes for the same password (random salt)', () => {
    const a = hashPassword('same-pass', undefined, 1024);
    const b = hashPassword('same-pass', undefined, 1024);
    expect(a).not.toBe(b);
    expect(verifyPasswordHash('same-pass', a)).toBe(true);
    expect(verifyPasswordHash('same-pass', b)).toBe(true);
  });
});

describe('system settings legacy compatibility', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('silently ignores removed proxy / CLI profile fields from old system.json', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-settings-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'system.json'), JSON.stringify({
      timezone: 'UTC',
      httpProxy: 'http://127.0.0.1:7890',
      noProxy: 'localhost',
      githubProxy: 'https://ghfast.top',
      allowedCliProfiles: ['pi', 'dsh'],
      cacheMaxMb: 256,
    }), 'utf8');

    const settings = readSystemSettings(dir);
    expect(settings.timezone).toBe('UTC');
    expect(settings.cacheMaxMb).toBe(256);
    expect(settings).not.toHaveProperty('httpProxy');
    expect(settings).not.toHaveProperty('noProxy');
    expect(settings).not.toHaveProperty('githubProxy');
    expect(settings).not.toHaveProperty('allowedCliProfiles');
  });
});
