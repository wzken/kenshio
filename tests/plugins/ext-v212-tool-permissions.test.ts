import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import * as sensePlugin from '../../plugins/ext-qq-sense/index.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

describe('v2.1.2 collaboration tool permissions', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('marks all four cross-plugin control tools adminOnly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-v212-perms-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('cognitive', { personas: createPersonaStore(db) } as never);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    await ctx.plugin({ name: sensePlugin.name, inject: ['pipeline'], apply: sensePlugin.apply }, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });

    const tools = new Map(ctx.pipeline.listTools().map((tool) => [tool.name, tool]));
    for (const name of ['persona_evolution_submit', 'qq_sense_snapshot', 'qq_sense_configure', 'qq_sense_clear']) {
      const tool = tools.get(name);
      expect(tool, `missing tool ${name}`).toBeTruthy();
      expect(tool?.spec.adminOnly, `${name} must be adminOnly`).toBe(true);
    }
  });
});
