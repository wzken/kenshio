import { afterEach, describe, expect, it, vi } from 'vitest';
import { atomRows, createFakeLlm, createLiveHarness, groupEvent, type LiveHarness } from './live-harness.ts';

describe('human approvals in the live ingress', () => {
  let harness: LiveHarness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('approves a blocking tool from the same session while denying a non-admin group owner', async () => {
    const llm = createFakeLlm({ toolCallsQueue: [[{ id: 'blocked-call', name: 'protected_test_tool', args: {} }]] });
    harness = await createLiveHarness({ admins: ['u1'], llm });
    const { ctx, db, ingress } = harness;
    const outcome = vi.fn();
    const pending = Promise.withResolvers<string>();
    ctx.pipeline.registerTool({
      name: 'protected_test_tool',
      description: 'Protected test action',
      resident: true,
      parameters: { type: 'object', properties: {} },
      async execute(_args, { signal }) {
        const answer = await ctx.approval.request({
          action: 'test:protected', summary: 'Protected action is waiting', waitForHuman: true,
          onPending: pending.resolve,
        }, signal);
        outcome(answer);
        return 'Test action ended';
      },
    });

    const controller = new AbortController();
    const started = ingress.submit(groupEvent({ text: '请执行测试操作。' }), controller.signal);
    try {
      const requestId = await pending.promise;
      const nonAdmin = vi.fn();
      await expect(ingress.submit(groupEvent({
        senderId: 'u2', senderRole: 'owner', text: `/approve ${requestId}`, reply: nonAdmin,
      }))).resolves.toEqual({ kind: 'handled' });
      expect(nonAdmin).toHaveBeenCalledWith(expect.stringContaining('管理员'));
      expect(outcome).not.toHaveBeenCalled();

      const reply = vi.fn();
      await expect(ingress.submit(groupEvent({ text: '/approvals', reply }))).resolves.toEqual({ kind: 'handled' });
      expect(reply).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${requestId}.*Protected action is waiting.*剩余`)));
      await expect(ingress.submit(groupEvent({ text: `/approve ${requestId}`, reply }))).resolves.toEqual({ kind: 'handled' });
      expect(reply).toHaveBeenCalledWith(expect.stringContaining(`已批准 ${requestId}`));
      await expect(started).resolves.toMatchObject({ kind: 'turn', result: { status: 'completed' } });
      expect(outcome).toHaveBeenCalledExactlyOnceWith('allowed-once');
      expect(atomRows(db).some(({ content }) => content.includes(`/approve ${requestId}`))).toBe(false);
    } finally {
      controller.abort();
      await started.catch(() => {});
    }
  }, 8_000);

  it('keeps approvals human-only despite permissive tool policy or an admin-context tool call', async () => {
    harness = await createLiveHarness({ admins: ['u1'] });
    const { ctx, ingress } = harness;
    const onApprove = vi.fn(() => ({ applied: true, summary: 'Saved', requiresRestart: true }));
    const proposal = ctx.approval.registerProposal({
      action: 'config:test', summary: 'Save test config', category: 'test',
      diff: [{ field: 'enabled', before: false, after: true }], onApprove,
    });
    if (!proposal.ok) throw new Error(proposal.error);
    const { requestId } = proposal;
    const text = `/approve ${requestId}`;
    const admin = groupEvent({ text });
    ctx.pipeline.setToolPolicy('approval_allow', { adminOnly: false, resident: true, triggers: ['approve'] });
    expect(ctx.pipeline.isSlashOnlyCommand(text)).toBe(true);
    expect(ctx.pipeline.selectTools(admin, { decidedBy: {} }, true).tools.map((tool) => tool.name))
      .not.toContain('approval_allow');
    await expect(ctx.pipeline.runTool('approval_allow', { input: requestId }, admin)).rejects.toThrow('human slash');
    await expect(ctx.pipeline.invokeTool('approval_allow', { input: requestId })).rejects.toThrow('human slash');
    const reply = vi.fn();
    await expect(ingress.submit(groupEvent({ text, synthetic: true, reply }))).resolves.toEqual({ kind: 'handled' });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('管理员'));
    await expect(ingress.submit(groupEvent({ text, senderId: 'u2', reply }))).resolves.toEqual({ kind: 'handled' });
    expect(onApprove).not.toHaveBeenCalled();

    await ingress.submit(groupEvent({ text: '/approvals', reply }));
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('enabled：false → true'));
    await ingress.submit(groupEvent({ text, reply }));
    expect(reply).toHaveBeenCalledWith(expect.stringContaining('需要重启'));
    expect(onApprove).toHaveBeenCalledOnce();
  });
});
