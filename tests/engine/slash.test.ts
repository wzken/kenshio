import { describe, expect, it, vi } from 'vitest';
import type { ScopeKey, UnifiedImpulse } from '../../src/contracts.ts';
import { ingestAndEnrich, shouldPersistImpulse } from '../../src/engine/graph.ts';
import {
  executeSlashCommand,
  parseSlashCommand,
  sanitizeSlashError,
} from '../../src/engine/slash.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const SCOPE = 'qq:group:100' as ScopeKey;

function impulse(overrides: Partial<UnifiedImpulse> = {}): UnifiedImpulse {
  return {
    id: 'impulse-1',
    kind: 'message',
    scopeKey: SCOPE,
    chatType: 'group',
    network: 'qq',
    senderId: 'u1',
    text: '/ping',
    receivedAt: NOW,
    ...overrides,
  };
}

describe('ENGINE-05 0-token 斜杠旁路', () => {
  it('ENGINE-05: 解析斜杠命令并绑定参数（含 _raw）', () => {
    const command = parseSlashCommand('/weather 北京 --days=3 --unit c --verbose');
    expect(command).toBeTruthy();
    expect(command?.name).toBe('weather');
    expect(command?._raw).toBe('北京 --days=3 --unit c --verbose');
    expect(command?.args).toMatchObject({ _0: '北京', days: 3, unit: 'c', verbose: true });

    expect(parseSlashCommand('/ping')).toMatchObject({ name: 'ping', _raw: '', args: {} });
    expect(parseSlashCommand('not a command')).toBeUndefined();
  });

  it('ENGINE-05: 执行时 skipMemory/skipLlm 为 true 且直通 handler', async () => {
    const handler = vi.fn(() => 'pong');
    const result = await executeSlashCommand('/ping', { ping: handler });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(result.skipMemory).toBe(true);
    expect(result.skipLlm).toBe(true);
    expect(result.result).toBe('pong');
    expect(result.command.name).toBe('ping');
  });

  it('ENGINE-05: 斜杠/skipMemory 在 IngestAndEnrich 即跳过 atoms，SlashBypass 前增量 0', () => {
    const db = openLedgerDb();
    const before = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;

    expect(shouldPersistImpulse(impulse({ text: '/ping' }))).toBe(false);
    const slash = ingestAndEnrich(db, impulse({ text: '/ping' }));
    expect(slash).toMatchObject({ persisted: false, atomsAdded: 0, reason: 'slash' });
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before);

    expect(shouldPersistImpulse(impulse({ text: '普通消息', skipMemory: true }))).toBe(false);
    const skipped = ingestAndEnrich(db, impulse({ text: '普通消息', skipMemory: true }));
    expect(skipped).toMatchObject({ persisted: false, atomsAdded: 0, reason: 'skip_memory' });
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before);

    const persisted = ingestAndEnrich(db, impulse({ text: '普通消息' }));
    expect(persisted).toMatchObject({ persisted: true, atomsAdded: 1, reason: 'persisted' });
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before + 1);
    db.close();
  });

  it('ENGINE-05: 异常统一脱敏，不泄露内部堆栈/路径/原始消息', () => {
    const error = new Error('ENOENT: /root/secret/path at internal.ts:42');
    const sanitized = sanitizeSlashError(error);
    expect(sanitized).not.toContain('/root');
    expect(sanitized).not.toContain('internal.ts');
    expect(sanitized).not.toContain('ENOENT');
    expect(sanitized).not.toContain('at ');
    expect(sanitized.length).toBeGreaterThan(0);
  });
});
