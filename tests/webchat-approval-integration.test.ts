import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as webchat from '../plugins/ext-webchat/index.ts';
import * as webui from '../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
import { atomRows, createLiveHarness } from './engine/live-harness.ts';

it('authorizes a waiting WebChat turn through the authenticated route in the same session', async () => {
  const admin = { platform: 'webchat', uid: 'web-admin' };
  const h = await createLiveHarness({ registerWebchatAdapter: false, admins: [admin] });
  const dataDir = path.join(h.root, 'data');
  const adminsPath = path.join(dataDir, 'admins.json');
  const password = 'webchat-approval-test-password';
  const sessionId = 'private:approval';
  let outcome: string | undefined;
  try {
    let onListening!: (port: number) => void;
    const listening = new Promise<number>((resolve) => { onListening = resolve; });
    await h.ctx.plugin(pluginManagerPlugin, { rootDir: h.root, dataDir });
    await h.ctx.plugin(webui, { rootDir: h.root, dataDir, host: '127.0.0.1', port: 0, password, onListening });
    const origin = `http://127.0.0.1:${await listening}`;
    await h.ctx.plugin({ name: webchat.name, inject: webchat.inject.required, apply: webchat.apply }, {
      __dataDir: dataDir, mockAsAdmin: true, mockUserId: admin.uid, allowObserveMemory: true,
    });
    h.ctx.pipeline.registerTool({
      name: 'wait_webchat_approval', description: 'Wait for a WebChat approval', resident: true, parameters: { type: 'object' },
      async execute(_args, call) {
        outcome = await h.ctx.approval.request({
          action: 'webchat-approval-test', summary: 'Confirm the WebChat operation', sessionId,
          requesterId: admin.uid, waitForHuman: true, timeoutMs: 5_000,
        }, call.signal);
        return outcome;
      },
    });
    h.llm.controller.toolCallsQueue.push([{ id: 'web-wait', name: 'wait_webchat_approval', args: {} }]);
    const login = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
    });
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    const send = (text: string, authenticated = true, requestId?: string) => fetch(`${origin}/api/ext/ext-webchat/send`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(authenticated ? { 'X-Kenshio-Token': token } : {}) },
      body: JSON.stringify({ sessionId, text, senderId: admin.uid, requestId }),
    });
    const first = send('执行需要审批的网页操作', true, 'pending-approval');
    await vi.waitFor(() => expect(h.ctx.approval.listPending()).toHaveLength(1));
    const lookup = `${origin}/api/ext/ext-webchat/sessions/${encodeURIComponent(sessionId)}/requests/pending-approval`;
    expect((await fetch(lookup)).status).toBe(401);
    const receipt = await fetch(lookup, { headers: { 'X-Kenshio-Token': token } });
    expect(receipt.headers.get('cache-control')).toContain('no-store');
    expect(await receipt.json()).toMatchObject({ received: true, message: { requestId: 'pending-approval' } });
    expect(await (await send('执行需要审批的网页操作', true, 'pending-approval')).json()).toMatchObject({ duplicate: true, received: true, replies: [] });
    const [{ requestId }] = h.ctx.approval.listPending();
    expect((await send(`/approve ${requestId}`, false)).status).toBe(401);

    fs.writeFileSync(adminsPath, JSON.stringify([{ ...admin, platform: 'onebot' }]));
    const denied = await send(`/approve ${requestId}`);
    expect(await denied.json()).toMatchObject({ ok: true, replies: [{ text: expect.stringContaining('管理员') }] });
    expect(h.ctx.approval.listPending().map((item) => item.requestId)).toEqual([requestId]);
    expect(await (await send('/unknown')).json()).toMatchObject({ ok: false, error: expect.stringContaining('正在执行') });
    expect(await (await send('普通消息')).json()).toMatchObject({ ok: false, error: expect.stringContaining('正在执行') });

    fs.writeFileSync(adminsPath, JSON.stringify([admin]));
    const reason = 'secret WebChat approval reason';
    const approved = await send(`/approve ${requestId} ${reason}`, true, 'approve-once');
    const result: unknown = await approved.json();
    expect(result).toMatchObject({ ok: true, message: { text: '/approve' }, replies: [{ text: expect.stringContaining('已批准') }] });
    expect(JSON.stringify(result)).not.toContain(reason);
    expect(await (await send(`/approve ${requestId} ${reason}`, true, 'approve-once')).json()).toMatchObject({ duplicate: true, received: true, message: { text: '/approve' } });
    expect(await (await first).json()).toMatchObject({ ok: true, replies: [{ text: '收到啦' }] });
    expect(outcome).toBe('allowed-once');
    expect(atomRows(h.db, 'web:private:approval').map((row) => row.content)).toEqual(['执行需要审批的网页操作', '收到啦']);
  } finally {
    await h.close();
  }
});
