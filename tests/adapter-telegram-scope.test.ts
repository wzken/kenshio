import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { UnifiedMessageEvent } from '../src/contracts.ts';
import { ingestAndEnrich } from '../src/engine/graph.ts';
import { impulseFromEvent, networkOfPlatform, scopeKeyOf, viewerOf } from '../src/engine/scope.ts';
import { createPrivacyWall, SAFE_SCOPE_KEY_RE } from '../src/ledger/privacy.ts';
import { createRecallService } from '../src/ledger/recall.ts';
import { initLedgerSchema } from '../src/ledger/schema.ts';
import { createCognitiveLedger } from '../src/ledger/service.ts';
import { createMediaVault } from '../src/runtime/media-vault.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';
import { openLedgerDb, selectVisibleIds } from './ledger/ledger-test-utils.ts';

const CHAT_ID = '-1001234567890';
const TELEGRAM = `telegram:group:${CHAT_ID}`;
const CAPABILITIES = { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] };

function groupEvent(platform: string, chatId: string): UnifiedMessageEvent {
  return {
    platform, chatType: 'group', sessionId: `group:${chatId}`, groupId: chatId,
    senderId: '42', senderName: 'Ada', isAtBot: true, isReplyToBot: false,
    text: 'hello', reply: async () => {},
  };
}

describe('Telegram scope isolation', () => {
  it.each([
    [' OneBot ', 'qq'], ['QQ', 'qq'], [undefined, 'qq'], ['', 'qq'],
    ['webchat', 'web'], ['WEB', 'web'], ['Telegram', 'telegram'], ['TG', 'telegram'],
    ['Custom_Net-1', 'custom_net-1'],
  ])('maps platform %s to network %s', (platform, network) => {
    expect(networkOfPlatform(platform)).toBe(network);
  });

  it('keeps signed Telegram chat IDs intact across scopes and impulses', () => {
    const event = groupEvent('telegram', CHAT_ID);
    expect(scopeKeyOf(event)).toBe(TELEGRAM);
    expect(scopeKeyOf({ ...event, sessionId: TELEGRAM })).toBe(TELEGRAM);
    expect(scopeKeyOf({ ...event, sessionId: `qq:group:${CHAT_ID}` })).toBe(TELEGRAM);
    expect(SAFE_SCOPE_KEY_RE.test(TELEGRAM)).toBe(true);
    expect(impulseFromEvent(event)).toMatchObject({ scopeKey: TELEGRAM, network: 'telegram', chatType: 'group' });
    expect(scopeKeyOf(groupEvent('onebot', '1'))).toBe('qq:group:1');
    expect(scopeKeyOf(groupEvent('webchat', '1'))).toBe('web:group:1');
    expect(viewerOf({ ...event, chatType: 'private', sessionId: 'telegram:private:42' }))
      .toMatchObject({ scopeKey: 'telegram:private:42', network: 'telegram', chatType: 'private', uid: '42' });
  });

  it('isolates ledger recall and group membership across Telegram, QQ, and web', () => {
    const db = openLedgerDb();
    try {
      const ledger = createCognitiveLedger(db);
      const privacy = createPrivacyWall(db);
      const recall = createRecallService(db);
      const events = [groupEvent('telegram', CHAT_ID), groupEvent('onebot', '1'), groupEvent('webchat', '1')];
      const viewers = events.map((event) => viewerOf(event));
      for (const viewer of viewers) {
        ledger.appendUtterance({ id: viewer.network, scopeKey: viewer.scopeKey, visibility: 'group_shared', content: 'camellia' });
        privacy.grantMembership({ uid: '42', scopeKey: viewer.scopeKey, alias: 'Ada' });
      }
      for (const viewer of viewers) {
        expect(selectVisibleIds(db, privacy.clause(viewer))).toEqual([viewer.network]);
        expect(recall.recall({ scopeKey: viewer.scopeKey, viewer, text: 'camellia' }).hits.map((hit) => hit.atomId))
          .toEqual([viewer.network]);
        const dm = { ...viewer, scopeKey: `${viewer.network}:private:42` as const, chatType: 'private' as const, uid: '42' };
        expect(privacy.recallScopes(dm)).toEqual([dm.scopeKey, viewer.scopeKey]);
        expect(selectVisibleIds(db, privacy.clause(dm))).toEqual([viewer.network]);
      }

      const mismatched = { scopeKey: 'telegram:private:42', network: 'qq', chatType: 'private', uid: '42' } as const;
      expect(privacy.clause(mismatched)).toEqual({ sql: '1 = 0', params: [] });
      expect(privacy.recallScopes(mismatched)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps Telegram group media out of QQ and web searches', async () => {
    const db = openLedgerDb();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-telegram-media-'));
    try {
      const vault = createMediaVault({ db, dataDir });
      const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await vault.put({ data, ext: 'png', mime: 'image/png', scopeKey: TELEGRAM, visibility: 'group_shared', caption: 'camellia' });
      const telegram = viewerOf(groupEvent('telegram', CHAT_ID));
      const qq = viewerOf(groupEvent('onebot', '1'));
      const web = viewerOf(groupEvent('webchat', '1'));
      const search = (viewer: typeof telegram) => vault.search({
        scopeKey: viewer.scopeKey, visibility: 'group_shared', viewer, text: 'camellia',
      });
      expect(search(telegram)).toEqual([expect.objectContaining({ scopeKey: TELEGRAM })]);
      expect(search(qq)).toEqual([]);
      expect(search(web)).toEqual([]);
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('routes unqualified proactive delivery by the signed scope network', async () => {
    const manager = createPlatformManager();
    const telegramSend = vi.fn();
    const qqSend = vi.fn();
    const webSend = vi.fn();
    try {
      manager.registerAdapter({ id: 'telegram', network: 'telegram', capabilities: CAPABILITIES, send: telegramSend });
      manager.registerAdapter({ id: 'onebot', network: 'qq', capabilities: CAPABILITIES, send: qqSend });
      manager.registerAdapter({ id: 'webchat', network: 'web', capabilities: CAPABILITIES, send: webSend });
      expect(manager.scopeKeyFor('telegram', TELEGRAM)).toBe(TELEGRAM);
      expect(manager.endpointFor('telegram', TELEGRAM)).toBe(TELEGRAM);
      expect(manager.endpointsFor(TELEGRAM)).toEqual([TELEGRAM]);
      const content = { text: 'hello' };
      expect(await manager.deliver({ scopeKey: TELEGRAM, adapterId: 'onebot', content })).toMatchObject({ ok: false });
      expect(await manager.deliver({ scopeKey: TELEGRAM, content })).toMatchObject({ ok: true, endpoint: TELEGRAM });
      expect(telegramSend).toHaveBeenCalledWith(expect.objectContaining({ targetId: CHAT_ID }), content);
      expect(qqSend).not.toHaveBeenCalled();
      expect(webSend).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });

  it('deduplicates Telegram message ids within one chat, including after restart', async () => {
    const db = openLedgerDb();
    const start = () => {
      const manager = createPlatformManager({ db });
      manager.registerAdapter({ id: 'telegram', network: 'telegram', capabilities: CAPABILITIES, async send() {} });
      return manager;
    };
    const input = { adapterId: 'telegram', targetId: CHAT_ID, chatType: 'group', messageId: '7', senderId: '42', text: 'hello' } as const;
    const first = start();
    try {
      expect(await first.ingest(input)).toMatchObject({ accepted: true, message: { scopeKey: TELEGRAM, messageId: '7' } });
      expect(await first.ingest({ ...input, targetId: '-1002' })).toMatchObject({ accepted: true });
      expect(await first.ingest(input)).toEqual({ accepted: false, reason: 'duplicate' });

      const restarted = start();
      try {
        expect(await restarted.ingest({ ...input, targetId: '-1002' })).toEqual({ accepted: false, reason: 'duplicate' });
        expect(await restarted.ingest({ ...input, targetId: '-1003' })).toMatchObject({ accepted: true });
      } finally {
        await restarted.close();
      }
    } finally {
      await first.close();
      db.close();
    }
  });

  it('refuses a conflicting unique index without replacing it', () => {
    const db = openLedgerDb();
    try {
      db.exec(`CREATE UNIQUE INDEX uq_atoms_adapter_message ON atoms (adapter_id, message_id)
        WHERE adapter_id IS NOT NULL AND message_id IS NOT NULL`);
      const before = db.serialize();
      expect(() => initLedgerSchema(db)).toThrow(/uq_atoms_adapter_message/);
      expect(db.serialize().equals(before)).toBe(true);
    } finally { db.close(); }
  });

  it('persists the same platform message ID in distinct chats on the current schema', () => {
    const db = openLedgerDb();
    try {
      const capture = (chatId: string) => ingestAndEnrich(db, impulseFromEvent({ ...groupEvent('telegram', chatId), messageId: '7' }));
      expect(capture(CHAT_ID).persisted).toBe(true);

      initLedgerSchema(db);

      expect(capture('-1002').persisted).toBe(true);
      expect(capture(CHAT_ID).persisted).toBe(false);
      expect(db.prepare('SELECT scope_key FROM atoms WHERE message_id = ? ORDER BY scope_key').all('7')).toEqual([
        { scope_key: TELEGRAM }, { scope_key: 'telegram:group:-1002' },
      ]);
    } finally {
      db.close();
    }
  });
});
