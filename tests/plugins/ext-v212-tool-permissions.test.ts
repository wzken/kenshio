import { personaHarness } from './persona-harness.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import * as sensePlugin from '../../plugins/ext-qq-sense/index.ts';

describe('v2.1.2 collaboration tool permissions', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  it('marks all four cross-plugin control tools adminOnly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-v212-perms-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { ctx } = await personaHarness(dir, cleanups);
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    await ctx.plugin({ name: sensePlugin.name, inject: ['pipeline'], apply: sensePlugin.apply }, { __dataDir: dir });

    const tools = new Map(ctx.pipeline.listTools().map((tool) => [tool.name, tool]));
    for (const name of ['persona_evolution_submit', 'qq_sense_snapshot', 'qq_sense_configure', 'qq_sense_clear']) {
      const tool = tools.get(name);
      expect(tool, `missing tool ${name}`).toBeTruthy();
      expect(tool?.spec.adminOnly, `${name} must be adminOnly`).toBe(true);
    }
  });
});
