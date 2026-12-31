import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applySystemSettingsPatch,
  DEFAULT_SYSTEM_SETTINGS,
  hashPassword,
  loadSystemSettings,
  readSystemSettings,
  saveSystemSettings,
  verifyPasswordHash,
} from '../src/runtime/system-settings.ts';

describe('webui password hashing', () => {
  it('round-trips with an explicit cost and records it in the string', () => {
    const stored = hashPassword('correct horse', 'fixedsalt', 1024);
    expect(stored.startsWith('scrypt:1024:fixedsalt:')).toBe(true);
    expect(verifyPasswordHash('correct horse', stored)).toBe(true);
    expect(verifyPasswordHash('wrong horse', stored)).toBe(false);
  });

  it('rejects legacy 3-part hashes produced with the default cost', () => {
    // 模拟旧版本写入的格式：scrypt:<salt>:<hash>（默认 N=16384）
    const legacy = hashPassword('legacy-pass', 'oldsalt', 16_384);
    const parts = legacy.split(':');
    const downgraded = `scrypt:${parts[2]}:${parts[3]}`;
    expect(verifyPasswordHash('legacy-pass', downgraded)).toBe(false);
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

describe('system settings proxy configuration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes missing settings from invalid or unreadable settings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-settings-'));
    dirs.push(dir);
    const file = path.join(dir, 'system.json');
    expect(loadSystemSettings(dir)).toEqual({ kind: 'missing' });
    for (const contents of ['null', '[]', '{"webuiPasswordHash":3}', '{broken']) {
      fs.writeFileSync(file, contents);
      expect(loadSystemSettings(dir).kind).toBe('unavailable');
      expect(() => saveSystemSettings(dir, DEFAULT_SYSTEM_SETTINGS)).toThrow('Cannot replace unreadable or invalid system.json');
      expect(fs.readFileSync(file, 'utf8')).toBe(contents);
    }
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    expect(loadSystemSettings(dir).kind).toBe('unavailable');
  });

  it.each([
    { githubProxy: 'https://example.org' },
    { allowedCliProfiles: ['pi'] },
    { noProxy: 'localhost' },
    { authRateLimit: { attempts: 1 } },
    { webuiPasswordHash: `scrypt:old:${'a'.repeat(64)}` },
  ])('rejects obsolete settings without replacing them: %j', fields => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-settings-'));
    dirs.push(dir);
    const file = path.join(dir, 'system.json');
    const text = JSON.stringify({ timezone: 'UTC', ...fields });
    expect(() => applySystemSettingsPatch(DEFAULT_SYSTEM_SETTINGS, fields)).toThrow();
    expect(() => saveSystemSettings(dir, { ...DEFAULT_SYSTEM_SETTINGS, ...fields } as typeof DEFAULT_SYSTEM_SETTINGS)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, text);
    expect(loadSystemSettings(dir).kind).toBe('unavailable');
    expect(() => readSystemSettings(dir)).toThrow(/system.json/);
    expect(() => saveSystemSettings(dir, DEFAULT_SYSTEM_SETTINGS)).toThrow(/Cannot replace/);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('reads, validates and persists proxy settings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-settings-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'system.json'), JSON.stringify({
      httpProxy: ' http://127.0.0.1:7890 ',
      noProxy: [' localhost ', 'localhost', '', '*.internal'],
    }), 'utf8');

    const settings = readSystemSettings(dir);
    expect(settings.httpProxy).toBe('http://127.0.0.1:7890');
    expect(settings.noProxy).toEqual(['localhost', '*.internal']);

    const patched = applySystemSettingsPatch(settings, {
      httpProxy: ' https://127.0.0.1:7890 ',
      noProxy: ['localhost', '127.0.0.1', '10.0.0.0/8'],
    });
    expect(patched.next.httpProxy).toBe('https://127.0.0.1:7890');
    expect(patched.next.noProxy).toEqual(['localhost', '127.0.0.1', '10.0.0.0/8']);
    expect(patched.next.noProxy).not.toBe(settings.noProxy);
    expect(patched.next.authRateLimit).not.toBe(settings.authRateLimit);
    expect(() => applySystemSettingsPatch(settings, { httpProxy: 1 })).toThrow(
      'Field "httpProxy" must be a string',
    );
    expect(() => applySystemSettingsPatch(settings, { httpProxy: 'socks5://127.0.0.1:1080' })).toThrow(
      'http:// or https://',
    );
    expect(() => applySystemSettingsPatch(settings, { httpProxy: 'not a url' })).toThrow(
      'http:// or https://',
    );
    expect(() => applySystemSettingsPatch(settings, { noProxy: [1] })).toThrow(
      'Field "noProxy" must be an array of strings',
    );
  });
});
