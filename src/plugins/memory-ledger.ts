import type { CognitiveLedger, Context } from '../contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { initConversationLedgerSchema } from '../ledger/quote-index.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemoryCommand } from '../engine/memory-command.ts';
import { registerPersonaSlash } from '../engine/persona-command.ts';
import { DEFAULT_PERSONA_BODY, DEFAULT_PERSONA_ID, DEFAULT_PERSONA_NAME } from '../engine/persona-resolve.ts';

/** 会话必需：账本、授权、人格和绑定不依赖任何长期学习服务。 */
export function installConversationLedger(ctx: Context): CognitiveLedger {
  const db = ctx.storage.db;
  initConversationLedgerSchema(db);
  const cognitive = createCognitiveLedger(db, () => {
    const provider = ctx.get('longTermMemory');
    if (provider?.mode === 'full' && provider.writer) return 'full';
    return provider?.mode === 'readonly' ? 'readonly' : 'off';
  });
  const writer = () => {
    const current = ctx.get('longTermMemory');
    if (current?.mode !== 'full' || !current.writer) throw new Error('长期记忆写入已关闭');
    return current.writer;
  };
  cognitive.appendClaim = input => writer().appendClaim(input);
  cognitive.link = input => writer().link(input);
  cognitive.supersede = input => writer().supersede(input);
  cognitive.coreBlocks.upsert = input => writer().upsertBlock(input);
  cognitive.personas.addSelfMemory = (id, input) => writer().addSelfMemory(id, input);
  if (!cognitive.personas.getDefault()) {
    cognitive.personas.create({ id: DEFAULT_PERSONA_ID, name: DEFAULT_PERSONA_NAME, body: DEFAULT_PERSONA_BODY });
  }
  ctx.provide('cognitive', cognitive);
  ctx.provide('sessionAccess', Object.freeze({
    privacy: cognitive.privacy, personas: cognitive.personas, get longTermMode() { return cognitive.longTermMode; },
  }));
  void ctx.inject(['pipeline'], (child) => registerPersonaSlash(child, cognitive.personas));
  return cognitive;
}

export function installMemoryCommands(ctx: Context, mode: 'full' | 'readonly'): void {
  const cognitive = ctx.cognitive;
  const db = ctx.storage.db;
  void ctx.inject(['pipeline', 'auth', 'approval'], (child) => {
    const controller = new AbortController();
    child.effect(() => () => controller.abort(new Error('memory-system unloaded')));
    registerMemoryCommand(child, mode);
    if (mode === 'readonly') return;
    const tools = createBuiltinToolRegistry({ db, privacy: cognitive.privacy, personas: cognitive.personas,
      auth: child.auth, approval: child.approval, toolNames: ['memory_save', 'memory_supersede'] });
    for (const spec of tools.tools) {
      child.pipeline.registerTool({ ...spec, async execute(args, call) {
        const signal = AbortSignal.any([controller.signal, call.signal]);
        signal.throwIfAborted();
        const result = await tools.execute(spec.name, args as Record<string, unknown>, { ...call, signal });
        if (!result.ok) throw new Error(result.reason ?? '记忆操作失败');
        return result.content ?? '';
      } });
    }
  });
}
