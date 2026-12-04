import { describe, expect, it } from 'vitest';
import type { PluginConfigSchema } from '../src/contracts.ts';
import { configChangesRequireRestart } from '../src/plugins/webui/plugin-utils.ts';
import * as embedBuiltinPlugin from '../src/plugins/embed-builtin.ts';
import * as storageSqlitePlugin from '../src/plugins/storage-sqlite/index.ts';
import * as webuiPlugin from '../src/plugins/webui/index.ts';

describe('requiresRestart config schema', () => {
  const schema: PluginConfigSchema = {
    title: 'restart test',
    fields: {
      host: { type: 'string', label: 'host', default: '127.0.0.1', requiresRestart: true },
      port: { type: 'number', label: 'port', default: 5340, requiresRestart: true },
      mode: { type: 'select', label: 'mode', options: ['safe', 'fast'], default: 'safe' },
      advancedValue: { type: 'string', label: 'advanced', default: 'x', advanced: true },
    },
  };

  it('only restarts for changed restart-sensitive fields', () => {
    expect(configChangesRequireRestart(schema, { host: '127.0.0.1', mode: 'safe' }, { mode: 'fast' })).toBe(false);
    expect(configChangesRequireRestart(schema, { host: '127.0.0.1' }, { host: '0.0.0.0' })).toBe(true);
    expect(configChangesRequireRestart(schema, { port: 5340 }, { port: 5341 })).toBe(true);
    expect(configChangesRequireRestart(
      schema,
      { advancedValue: 'x' },
      { advancedValue: 'y' },
    )).toBe(false);
  });

  it('treats an omitted value and its schema default as unchanged', () => {
    expect(configChangesRequireRestart(schema, {}, {})).toBe(false);
    expect(configChangesRequireRestart(schema, undefined, { host: '127.0.0.1', port: 5340 })).toBe(false);
    expect(configChangesRequireRestart(schema, {}, { host: '127.0.0.2' })).toBe(true);
  });

  it('marks startup-bound fields on the real core plugin schemas', () => {
    expect(webuiPlugin.schema.fields.host?.requiresRestart).toBe(true);
    expect(webuiPlugin.schema.fields.port?.requiresRestart).toBe(true);
    expect(storageSqlitePlugin.schema.fields.dbPath?.requiresRestart).toBe(true);
    expect(storageSqlitePlugin.schema.fields.memberAliasTtlDays?.requiresRestart).toBe(true);
    expect(embedBuiltinPlugin.schema.fields.modelId?.requiresRestart).toBe(true);
    expect(embedBuiltinPlugin.schema.fields.localModelDir?.requiresRestart).toBe(true);
    expect(storageSqlitePlugin.schema.fields.dbPath?.advanced).toBe(true);
  });
});
