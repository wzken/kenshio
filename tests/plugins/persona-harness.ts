import { Context, type ExtPage, type WebuiRequest, type WebuiResponse } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import * as conversation from '../../src/plugins/conversation-core.ts';
import * as memory from '../../src/plugins/memory-system.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { initLedgerSchema } from '../../src/ledger/schema.ts';
import { createFakeLlm } from '../engine/live-harness.ts';

/** Real scoped providers, with only the model and HTTP transport replaced. */
export async function personaHarness(dataDir: string, cleanups: Array<() => Promise<void> | void>, options: {
  model?: (ctx: Context) => void;
  initial?: { id: string; name: string; body: string };
} = {}) {
  const ctx = new Context();
  cleanups.push(() => ctx.root.fiber.dispose());
  await ctx.plugin(pipeline);
  await ctx.plugin(storage, { dataDir, dbPath: ':memory:' });
  const db = ctx.storage.db;
  if (options.initial) {
    initLedgerSchema(db);
    createPersonaStore(db).create(options.initial);
  }
  if (options.model) options.model(ctx);
  else ctx.provide('llm', createFakeLlm().service);
  const routes = new Map<string, (req: WebuiRequest, res: WebuiResponse) => unknown>();
  const pages: ExtPage[] = [];
  ctx.provide('webui', {
    isAuthDisabled: () => false,
    registerPage(page) { pages.push(page); return () => { pages.splice(pages.indexOf(page), 1); }; },
    registerRoute(_owner, method, path, handler) {
      const key = `${method} ${path}`;
      routes.set(key, handler);
      return () => { routes.delete(key); };
    },
    registerAction: () => () => {}, registerAuthHook: () => () => {}, invalidateSessions() {},
  });
  await ctx.plugin(conversation);
  await ctx.plugin(memory);
  async function request(route: string, req: WebuiRequest = {}) {
    let status = 200;
    let body: unknown;
    const result = await routes.get(route)!(req, {
      writeHead(code) { status = code; },
      end(chunk) { body = JSON.parse(String(chunk)); },
    });
    return { status, body: body ?? result };
  }
  return { ctx, db, personas: ctx.sessionAccess.personas, routes, pages, request };
}
