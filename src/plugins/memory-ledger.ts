import type { Context } from '../contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { initLedgerSchema } from '../ledger/schema.ts';
import { createBuiltinToolRegistry } from '../engine/builtin-tools.ts';
import { registerMemoryCommand } from '../engine/memory-command.ts';
import { registerPersonaSlash } from '../engine/persona-command.ts';
import { DEFAULT_PERSONA_BODY, DEFAULT_PERSONA_ID, DEFAULT_PERSONA_NAME } from '../engine/persona-resolve.ts';
import { LEDGER_ROUTES } from '../studio/cognitive-api.ts';
import { registerMemoryStudio } from '../studio/memory-registration.ts';

export { LEDGER_ROUTES as studioRoutes };
export const name = 'memory-ledger';
export const inject = ['storage'];

export function apply(ctx: Context): void {
  const db = ctx.storage.db;
  initLedgerSchema(db);
  const cognitive = createCognitiveLedger(db);
  if (!cognitive.personas.getDefault()) {
    cognitive.personas.create({ id: DEFAULT_PERSONA_ID, name: DEFAULT_PERSONA_NAME, body: DEFAULT_PERSONA_BODY });
  }
  ctx.provide('cognitive', cognitive);
  void ctx.inject(['pipeline', 'auth', 'approval'], (child) => {
    const tools = createBuiltinToolRegistry({ db, privacy: cognitive.privacy, personas: cognitive.personas,
      auth: child.auth, approval: child.approval, toolNames: ['memory_save', 'memory_supersede'] });
    for (const spec of tools.tools) {
      child.pipeline.registerTool({ ...spec, async execute(args, call) {
        const result = await tools.execute(spec.name, args as Record<string, unknown>, call);
        if (!result.ok) throw new Error(result.reason ?? '记忆操作失败');
        return result.content ?? '';
      } });
    }
    registerPersonaSlash(child, cognitive.personas);
    registerMemoryCommand(child);
  });
  void ctx.inject(['webui'], (child) => registerMemoryStudio(child, name, LEDGER_ROUTES));
}
