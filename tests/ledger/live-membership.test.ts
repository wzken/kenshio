import { afterEach, describe, expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { atomRows, createLiveHarness, groupEvent, type LiveHarness } from '../engine/live-harness.ts';

/**
 * 活体闭环 6：群成员授权与退群收权（P1-9）。
 * 走真实 adapter-onebot 语义：notice → PlatformManager.ingestNotice → onNotice → PrivacyWall。
 */
describe('LIVE 群成员权限闭环', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(): Promise<LiveHarness> {
    const created = await createLiveHarness();
    cleanups.push(() => created.close());
    return created;
  }

  function recallFor(h: LiveHarness, scopeKey: string, uid: string, text: string) {
    const recall = h.ctx.get('recall');
    if (!recall) throw new Error('recall missing');
    return recall.recall({
      scopeKey: scopeKey as ScopeKey,
      viewer: { scopeKey: scopeKey as ScopeKey, network: 'qq', chatType: 'private', uid },
      text,
    });
  }

  it('LIVE-06: 旁听发言即授权；group_decrease 立即收权，同一私聊查询归零', async () => {
    const h = await harness();
    // 群里没 @Bot：走 observe_branch，但成员别名必须照样刷新
    await h.send(groupEvent({ text: '我家猫叫团子', messageId: 'm-mem-1', isAtBot: false }));
    const groupAtom = atomRows(h.db, 'qq:group:100')[0]!;

    const before = recallFor(h, 'qq:private:u1', 'u1', '团子');
    expect(before.hits.map((hit) => hit.atomId)).toContain(groupAtom.id);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM member_aliases').get()).toEqual({ c: 1 });

    // 退群通知：adapter 语义的 raw 事件
    h.platform.ingestNotice({
      adapterId: 'onebot',
      raw: {
        post_type: 'notice',
        notice_type: 'group_decrease',
        group_id: 100,
        user_id: 'u1',
        operator_id: 999,
        time: Math.floor(Date.now() / 1000),
      },
    });

    expect(h.db.prepare('SELECT COUNT(*) AS c FROM member_aliases').get()).toEqual({ c: 0 });
    const after = recallFor(h, 'qq:private:u1', 'u1', '团子');
    expect(after.hits.map((hit) => hit.atomId)).not.toContain(groupAtom.id);
  });

  it('LIVE-06b: 未授权群的 group_shared 事实不会出现在私聊召回中', async () => {
    const h = await harness();
    await h.send(groupEvent({ text: 'A 群秘密', messageId: 'm-mem-2', groupId: '200', sessionId: 'group:200', senderId: 'u1' }));
    const other = atomRows(h.db, 'qq:group:200')[0]!;

    // u1 只授权了 200 群；查询里指向 u2 的私聊作用域不得命中
    const leak = recallFor(h, 'qq:private:u1', 'u1', 'A 群秘密');
    expect(leak.hits.map((hit) => hit.atomId)).toContain(other.id);

    const stranger = recallFor(h, 'qq:private:u2', 'u2', 'A 群秘密');
    expect(stranger.hits.map((hit) => hit.atomId)).not.toContain(other.id);
  });
});
