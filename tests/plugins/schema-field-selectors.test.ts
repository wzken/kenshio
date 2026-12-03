import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, type PluginConfigSchema } from '../../src/contracts.ts';
import { PluginManagerServiceImpl } from '../../src/plugins/webui/plugin-manager.ts';
import { fillSchemaDefaults, filterConfigBySchema } from '../../src/plugins/webui/plugin-utils.ts';

const roots: string[] = [];
const contexts: Context[] = [];

const selectorSchema: PluginConfigSchema = {
  title: '选择器测试',
  fields: {
    personaId: { type: 'persona', label: '人格' },
    scopeKey: { type: 'scope', label: '单个作用域' },
    scopes: { type: 'scope', label: '多个作用域', multiple: true },
  },
};

function makeManager(): PluginManagerServiceImpl {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-schema-selectors-'));
  roots.push(root);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const ctx = new Context();
  contexts.push(ctx);
  return new PluginManagerServiceImpl(ctx, {
    rootDir: root,
    dataDir,
    corePlugins: [{ name: 'selector-demo', schema: selectorSchema }],
  });
}

afterEach(async () => {
  while (contexts.length) await contexts.pop()!.root.fiber.dispose();
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('persona/scope schema selectors', () => {
  it('accepts valid selector values and rejects wrong types or overlong personas', () => {
    const valid = {
      personaId: 'p'.repeat(128),
      scopeKey: 'qq:group:100',
      scopes: ['qq:group:100', 'qq:private:u1'],
    };
    expect(filterConfigBySchema(selectorSchema, { ...valid, unknown: 'drop' })).toEqual(valid);
    expect(
      filterConfigBySchema(selectorSchema, {
        personaId: 'p'.repeat(129),
        scopeKey: ['qq:group:100'],
        scopes: ['qq:group:100', 42],
      }),
    ).toEqual({});
    expect(
      filterConfigBySchema(selectorSchema, {
        personaId: 123,
        scopeKey: null,
        scopes: 'qq:group:100',
      }),
    ).toEqual({});
  });

  it('deep-clones selector defaults for each load', () => {
    const schema: PluginConfigSchema = {
      title: 'defaults',
      fields: {
        personaId: { type: 'persona', label: '人格', default: 'kenshio' },
        scopes: { type: 'scope', label: '多个作用域', multiple: true, default: ['qq:group:1'] },
        single: { type: 'scope', label: '单个作用域', default: 'qq:private:u1' },
      },
    };
    const first = fillSchemaDefaults(schema, undefined);
    const second = fillSchemaDefaults(schema, undefined);
    expect(first).toEqual({
      personaId: 'kenshio',
      scopes: ['qq:group:1'],
      single: 'qq:private:u1',
    });
    expect(first.scopes).not.toBe(second.scopes);
    (first.scopes as string[]).push('qq:group:2');
    expect(second.scopes).toEqual(['qq:group:1']);
  });

  it('normalizes selector values on the server plugin-config save path', async () => {
    const manager = makeManager();
    await manager.savePluginConfig('selector-demo', {
      personaId: 'p'.repeat(128),
      scopeKey: 'qq:group:100',
      scopes: ['qq:group:100', 'qq:private:u1'],
    });
    expect(manager.listDetailed().find((item) => item.id === 'selector-demo')?.config).toEqual({
      personaId: 'p'.repeat(128),
      scopeKey: 'qq:group:100',
      scopes: ['qq:group:100', 'qq:private:u1'],
    });

    await manager.savePluginConfig('selector-demo', {
      personaId: 'p'.repeat(129),
      scopeKey: ['qq:group:100'],
      scopes: ['qq:group:100', 1],
    });
    expect(manager.listDetailed().find((item) => item.id === 'selector-demo')?.config).toEqual({});
  });
});
