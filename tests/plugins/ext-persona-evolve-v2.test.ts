import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  type ApprovalRequest,
  type ToolCallContext,
  type ToolSpec,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import { BLOCK_START, readBlock } from '../../plugins/ext-persona-evolve/block.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

function event(): UnifiedMessageEvent {
  return {
    platform: 'onebot',
    chatType: 'group',
    sessionId: 'group:1',
    groupId: '1',
    senderId: '10001',
    senderName: 'admin',
    isAtBot: true,
    isReplyToBot: false,
    text: '/persona-evolve',
    reply: async () => {},
  } as unknown as UnifiedMessageEvent;
}

const call = (): ToolCallContext => ({
  event: event(),
  signal: new AbortController().signal,
});

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('PLUGIN-02 persona-evolve 接入 SQLite PersonaStore', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(approval: 'allowed-once' | 'rejected' = 'allowed-once') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-evolve-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const personas = createPersonaStore(db);
    personas.create({
      id: 'kenshio',
      name: '栞汐',
      body: '你是栞汐。\n\n手写规则：不要卖萌。',
    });
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas } as never);
    const asked: ApprovalRequest[] = [];
    ctx.provide('approval', {
      request: async (request: ApprovalRequest) => {
        asked.push(request);
        request.onPending?.('apr-m4');
        return approval;
      },
    } as never);
    const tools = new Map<string, ToolSpec>();
    const original = ctx.pipeline.registerTool.bind(ctx.pipeline);
    ctx.pipeline.registerTool = ((spec: ToolSpec) => {
      tools.set(spec.name, spec);
      return original(spec);
    }) as typeof ctx.pipeline.registerTool;
    await ctx.plugin(evolvePlugin, { __dataDir: dataDir });
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, dataDir, db, personas, tools, asked };
  }

  it('PLUGIN-02: 经 ctx.cognitive.personas 提议/审批并只改 IRIS_EVOLUTION 区块，不落 personas.json', async () => {
    const h = await setup('allowed-once');
    const output = String(await h.tools.get('persona_evolve_propose')!.execute(
      { block: '群友喜欢被叫"老铁"。' },
      call(),
    ));
    expect(output).toBeTruthy();
    const pending = h.personas.listEvolutions('kenshio', 'pending');
    expect(pending).toHaveLength(1);
    const evolution = pending[0]!;
    expect(evolution.block).toBe('IRIS_EVOLUTION');
    expect(evolution.baseRevision).toBe(1);
    expect(evolution.proposedBody).toContain('不要卖萌');
    expect(readBlock(evolution.proposedBody)).toContain('老铁');
    // 审批前正文不变
    expect(h.personas.get('kenshio')?.body).toBe('你是栞汐。\n\n手写规则：不要卖萌。');

    const submit = String(await h.tools.get('persona_evolve_decide')!.execute(
      { id: evolution.id, decision: 'approve' },
      call(),
    ));
    expect(submit).toContain('审批');
    await waitFor(() => h.personas.listEvolutions('kenshio', 'approved').length === 1);
    const updated = h.personas.get('kenshio')!;
    expect(updated.body).toContain(BLOCK_START);
    expect(readBlock(updated.body)).toContain('老铁');
    expect(updated.revision).toBe(2);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]?.action).toContain('persona');
    expect(fs.existsSync(path.join(h.dataDir, 'plugin-data', 'ext-persona', 'personas.json'))).toBe(false);
  });

  it('PLUGIN-02: persona-learn 仅通过 persona_evolve_propose 工具交接，不直接读写 personas.json', () => {
    const source = fs.readFileSync(path.resolve('plugins/ext-persona-learn/index.ts'), 'utf8');
    expect(source).toContain("persona/evolution-submit");
    expect(source).not.toContain('personas.json');
  });

  it('PLUGIN-02: 审批仅认 allowed-once，rejected 不改正文', async () => {
    const h = await setup('rejected');
    await h.tools.get('persona_evolve_propose')!.execute({ block: '不应应用' }, call());
    const evolution = h.personas.listEvolutions('kenshio', 'pending')[0]!;
    await h.tools.get('persona_evolve_decide')!.execute(
      { id: evolution.id, decision: 'approve' },
      call(),
    );
    await waitFor(() => h.personas.listEvolutions('kenshio', 'rejected').length === 1);
    expect(h.personas.get('kenshio')?.body).toBe('你是栞汐。\n\n手写规则：不要卖萌。');
    expect(h.personas.listEvolutions('kenshio', 'approved')).toHaveLength(0);
  });

  it('PLUGIN-02: baseRevision 并发冲突时拒绝覆盖外部新正文', async () => {
    const h = await setup('allowed-once');
    await h.tools.get('persona_evolve_propose')!.execute({ block: '候选区块' }, call());
    const evolution = h.personas.listEvolutions('kenshio', 'pending')[0]!;
    h.personas.update('kenshio', { body: '外部编辑后的正文' });

    const output = String(await h.tools.get('persona_evolve_decide')!.execute(
      { id: evolution.id, decision: 'approve' },
      call(),
    ));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.personas.get('kenshio')?.body).toBe('外部编辑后的正文');
    expect(h.personas.get('kenshio')?.body).not.toContain(BLOCK_START);
    expect(output).toMatch(/冲突|已停止|并发/i);
  });
});
