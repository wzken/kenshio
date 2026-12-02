import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelCatalogEntry } from '../src/plugins/llm-router.ts';
import {
  MODEL_STORE_SCHEMA_VERSION,
  MASKED_API_KEY,
  MASKED_SECRET,
  ModelsStoreError,
  addManualModel,
  createSource,
  deleteModel,
  deleteSource,
  discoverSourceModels,
  findCorruptModelStoreFiles,
  getProvider,
  getSource,
  listProviders,
  listSources,
  mergeDiscoveredCatalog,
  normalizeModelsStore,
  previewSourceModels,
  readIgnoredModelUids,
  readModelsView,
  readRoles,
  restoreIgnoredModel,
  setProviderEnabled,
  setProviderOverride,
  updateSource,
  writeRoles,
} from '../src/plugins/webui/models-store.ts';

/**
 * 双文件模型存储：endpoints.json + model-catalog.json。
 *
 * 覆盖旧文件一次性迁移、source/provider CRUD、覆写与忽略清单内嵌、手动条目保护、
 * 探测预览/落盘、角色读写、损坏文件保护。
 */
describe('models-store (two-file model storage)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function makeDataDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-models-store-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function writeJson(dataDir: string, name: string, value: unknown): void {
    fs.writeFileSync(path.join(dataDir, name), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  }

  function readJson(dataDir: string, name: string): Record<string, any> {
    return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')) as Record<string, any>;
  }

  function readText(dataDir: string, name: string): string {
    return fs.readFileSync(path.join(dataDir, name), 'utf8');
  }

  const CAPS = { vision: false, tools: true, jsonMode: true, reasoning: false, embedding: false, decision: false };

  function autoEntry(uid: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const [endpointId, ...rest] = uid.split('/');
    return {
      uid,
      endpointId,
      modelId: rest.join('/'),
      capabilities: { ...CAPS },
      quirks: {},
      discoveredAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function baseEndpoints(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: MODEL_STORE_SCHEMA_VERSION,
      endpoints: [{ id: 'src-a', protocol: 'openai', baseUrl: 'https://api.example.com/v1' }],
      roles: {},
      embedProfiles: {},
      overrides: {},
      ignoredUids: [],
      ...extra,
    };
  }

  async function captureStoreError(task: Promise<unknown>): Promise<ModelsStoreError> {
    try {
      await task;
    } catch (err) {
      expect(err).toBeInstanceOf(ModelsStoreError);
      return err as ModelsStoreError;
    }
    throw new Error('expected ModelsStoreError to be thrown');
  }

  function captureSyncStoreError(fn: () => unknown): ModelsStoreError {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(ModelsStoreError);
      return err as ModelsStoreError;
    }
    throw new Error('expected ModelsStoreError to be thrown');
  }

  it('migrates legacy files into endpoints.json once, renames them, and is idempotent', () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', {
      endpoints: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-live-1' }],
      roles: { chat: { primary: 'openai/gpt-4o' } },
    });
    writeJson(dataDir, 'model-catalog.json', {
      'openai/gpt-4o': autoEntry('openai/gpt-4o', { quirks: { dropTopP: true } }),
      'ghost/orphan': autoEntry('ghost/orphan', { manual: 'true' }),
    });
    writeJson(dataDir, 'model-overrides.json', {
      'openai/gpt-4o': { enabled: false, capabilities: { vision: true } },
    });
    writeJson(dataDir, 'model-catalog-ignore.json', ['ghost/orphan']);
    const originalEndpoints = readText(dataDir, 'endpoints.json');
    const originalCatalog = readText(dataDir, 'model-catalog.json');
    const originalOverrides = readText(dataDir, 'model-overrides.json');
    const originalIgnore = readText(dataDir, 'model-catalog-ignore.json');

    const first = normalizeModelsStore(dataDir);
    expect(first.changed).toBe(true);
    expect(first.changedFiles.sort()).toEqual(['endpoints.json', 'model-catalog.json']);
    expect(first.orphanUids).toEqual(['ghost/orphan']);
    expect(first.warnings.join('\n')).toContain('model-overrides.json');

    const endpoints = readJson(dataDir, 'endpoints.json');
    expect(endpoints.schemaVersion).toBe(MODEL_STORE_SCHEMA_VERSION);
    expect(endpoints.roles).toEqual({ chat: { primary: 'openai/gpt-4o' } });
    expect(endpoints.embedProfiles).toEqual({});
    expect(endpoints.endpoints[0].apiKey).toBe('sk-live-1');
    expect(endpoints.overrides).toEqual({
      'openai/gpt-4o': { enabled: false, capabilities: { vision: true } },
    });
    expect(endpoints.ignoredUids).toEqual(['ghost/orphan']);

    const catalog = readJson(dataDir, 'model-catalog.json');
    expect(Object.keys(catalog).sort()).toEqual(['ghost/orphan', 'openai/gpt-4o']);
    expect(catalog['openai/gpt-4o'].quirks).toEqual({ dropTopP: true });
    expect(catalog['ghost/orphan'].manual).toBe(true);

    // 旧文件原样改名为 .migrated.bak，不再参与读写。
    expect(fs.existsSync(path.join(dataDir, 'model-overrides.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'model-catalog-ignore.json'))).toBe(false);
    expect(readText(dataDir, 'model-overrides.json.migrated.bak')).toBe(originalOverrides);
    expect(readText(dataDir, 'model-catalog-ignore.json.migrated.bak')).toBe(originalIgnore);
    expect(readText(dataDir, 'endpoints.json.bak')).toBe(originalEndpoints);
    expect(readText(dataDir, 'model-catalog.json.bak')).toBe(originalCatalog);

    const snapshot = {
      endpoints: readText(dataDir, 'endpoints.json'),
      catalog: readText(dataDir, 'model-catalog.json'),
      endpointsBak: readText(dataDir, 'endpoints.json.bak'),
    };
    const second = normalizeModelsStore(dataDir);
    expect(second.changed).toBe(false);
    expect(second.changedFiles).toEqual([]);
    expect(second.warnings).toEqual([]);
    expect(readText(dataDir, 'endpoints.json')).toBe(snapshot.endpoints);
    expect(readText(dataDir, 'model-catalog.json')).toBe(snapshot.catalog);
    expect(readText(dataDir, 'endpoints.json.bak')).toBe(snapshot.endpointsBak);
  });

  it('aborts migration when a legacy file is corrupt and never renames it', () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    writeJson(dataDir, 'model-overrides.json', {});
    fs.writeFileSync(path.join(dataDir, 'model-catalog-ignore.json'), '{ broken', 'utf8');
    const endpointsBefore = readText(dataDir, 'endpoints.json');

    const err = captureSyncStoreError(() => normalizeModelsStore(dataDir));
    expect(err.status).toBe(500);
    expect(err.message).toContain('model-catalog-ignore.json');
    expect(readText(dataDir, 'endpoints.json')).toBe(endpointsBefore);
    expect(fs.existsSync(path.join(dataDir, 'model-overrides.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'model-catalog-ignore.json'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'model-catalog-ignore.json.migrated.bak'))).toBe(false);
  });

  it('creates/updates sources with masked apiKey and header sentinel semantics', async () => {
    const dataDir = makeDataDir();
    const created = await createSource(dataDir, {
      id: 'src-a',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-secret-1',
      headers: { Authorization: 'Bearer header-secret', 'X-Org': 'kenshio' },
      label: '示例源',
    });
    expect(created.apiKey).toBe(MASKED_API_KEY);
    expect(created.headers).toEqual({ Authorization: MASKED_SECRET, 'X-Org': 'kenshio' });
    expect(created.modelCount).toBe(0);
    expect(listSources(dataDir)[0].apiKey).toBe(MASKED_API_KEY);
    expect(JSON.stringify(listSources(dataDir))).not.toContain('header-secret');

    const onDisk = readJson(dataDir, 'endpoints.json');
    expect(onDisk.endpoints[0].apiKey).toBe('sk-secret-1');
    expect(onDisk.endpoints[0].headers.Authorization).toBe('Bearer header-secret');
    expect(onDisk.schemaVersion).toBe(MODEL_STORE_SCHEMA_VERSION);

    const updated = await updateSource(dataDir, 'src-a', {
      apiKey: MASKED_API_KEY,
      baseUrl: 'https://api.example.com/v2',
      enabled: false,
      headers: { ...created.headers, 'X-Org': 'kenshio-2' },
    });
    expect(updated.source.apiKey).toBe(MASKED_API_KEY);
    expect(updated.source.baseUrl).toBe('https://api.example.com/v2');
    expect(updated.source.enabled).toBe(false);
    const afterUpdate = readJson(dataDir, 'endpoints.json').endpoints[0];
    expect(afterUpdate.apiKey).toBe('sk-secret-1');
    expect(afterUpdate.headers).toEqual({ Authorization: 'Bearer header-secret', 'X-Org': 'kenshio-2' });

    await updateSource(dataDir, 'src-a', { apiKey: '', headers: null });
    expect(readJson(dataDir, 'endpoints.json').endpoints[0].apiKey).toBeUndefined();
    expect(readJson(dataDir, 'endpoints.json').endpoints[0].headers).toBeUndefined();
    expect(getSource(dataDir, 'src-a')?.id).toBe('src-a');
    expect(getSource(dataDir, 'nope')).toBeUndefined();

    const duplicate = await captureStoreError(
      createSource(dataDir, { id: 'src-a', protocol: 'openai', baseUrl: 'https://x.example.com/v1' }),
    );
    expect(duplicate.status).toBe(409);
    for (const badSource of [
      { id: 'bad/id', protocol: 'openai', baseUrl: 'https://x.example.com/v1' },
      { id: 'ok', protocol: 'builtin', baseUrl: 'https://x.example.com/v1' },
      { id: 'ok', protocol: 'openai', baseUrl: 'ftp://x.example.com/v1' },
      { id: 'ok', protocol: 'openai', baseUrl: 'https://x.example.com/v1', headers: { A: 1 } },
      { id: '', protocol: 'openai', baseUrl: 'https://x.example.com/v1' },
    ]) {
      expect((await captureStoreError(createSource(dataDir, badSource))).status, JSON.stringify(badSource)).toBe(400);
    }
    const sentinel = await captureStoreError(
      updateSource(dataDir, 'src-a', { headers: { Authorization: MASKED_SECRET } }),
    );
    expect(sentinel.status).toBe(400);
  });

  it('renames a source atomically across catalog/overrides/roles/embedProfiles/ignoredUids', async () => {
    const dataDir = makeDataDir();
    writeJson(
      dataDir,
      'endpoints.json',
      baseEndpoints({
        roles: { chat: { primary: 'src-a/gpt-4o', fallback: 'other/keep' } },
        embedProfiles: {
          text: {
            id: 'src-a-profile',
            modality: 'text',
            modelUid: 'src-a/gpt-4o',
            dim: 768,
            mrl: false,
            hotDim: 768,
            coldDim: 768,
            coldType: 'float',
            queryPrefix: '',
            docPrefix: '',
            maxTokens: 2048,
          },
        },
        overrides: { 'src-a/gpt-4o': { enabled: false } },
        ignoredUids: ['src-a/gpt-4o'],
      }),
    );
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/gpt-4o': autoEntry('src-a/gpt-4o'),
      'src-b/gpt-4o': autoEntry('src-b/gpt-4o'),
    });
    const endpointsBefore = readText(dataDir, 'endpoints.json');
    const catalogBefore = readText(dataDir, 'model-catalog.json');

    const conflict = await captureStoreError(updateSource(dataDir, 'src-a', { id: 'src-b' }));
    expect(conflict.status).toBe(409);
    expect(conflict.details?.catalogConflicts).toEqual(['src-b/gpt-4o']);
    expect(readText(dataDir, 'endpoints.json')).toBe(endpointsBefore);
    expect(readText(dataDir, 'model-catalog.json')).toBe(catalogBefore);

    const renamed = await updateSource(dataDir, 'src-a', { id: 'src-c' });
    expect(renamed.renamed).toEqual({
      from: 'src-a',
      to: 'src-c',
      migrated: { catalog: 1, overrides: 1, roles: 1, embedProfiles: 1, ignored: 1 },
    });
    const endpoints = readJson(dataDir, 'endpoints.json');
    expect(endpoints.endpoints.map((item: { id: string }) => item.id)).toEqual(['src-c']);
    expect(endpoints.roles.chat).toEqual({ primary: 'src-c/gpt-4o', fallback: 'other/keep' });
    expect(endpoints.embedProfiles.text.modelUid).toBe('src-c/gpt-4o');
    expect(endpoints.overrides).toEqual({ 'src-c/gpt-4o': { enabled: false } });
    expect(endpoints.ignoredUids).toEqual(['src-c/gpt-4o']);
    expect(readJson(dataDir, 'model-catalog.json')['src-c/gpt-4o'].uid).toBe('src-c/gpt-4o');
    expect(readJson(dataDir, 'model-catalog.json')['src-a/gpt-4o']).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'model-catalog.json.bak'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'endpoints.json.bak'))).toBe(true);
  });

  it('blocks source deletion while referenced and cascade clears models plus role/embed refs', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', {
      ...baseEndpoints(),
      endpoints: [
        { id: 'src-a', protocol: 'openai', baseUrl: 'https://api.example.com/v1' },
        { id: 'src-b', protocol: 'openai', baseUrl: 'https://api.example.com/v1' },
      ],
      roles: { chat: { primary: 'src-a/m1', fallback: 'src-b/m2' }, judge: { primary: 'src-b/m2' } },
      embedProfiles: {
        vision: {
          id: 'vision-profile',
          modality: 'vision',
          modelUid: 'src-a/m1',
          dim: 768,
          mrl: false,
          hotDim: 768,
          coldDim: 768,
          coldType: 'int8',
          queryPrefix: '',
          docPrefix: '',
          maxTokens: 2048,
        },
      },
      overrides: { 'src-a/m1': { enabled: false }, 'src-b/m2': { enabled: false } },
      ignoredUids: ['src-a/gone', 'src-b/gone'],
    });
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/m1': autoEntry('src-a/m1'),
      'src-b/m2': autoEntry('src-b/m2'),
    });

    const blocked = await captureStoreError(deleteSource(dataDir, 'src-a'));
    expect(blocked.status).toBe(409);
    expect(blocked.details?.modelCount).toBe(1);
    expect(blocked.details?.roleRefs).toEqual([{ role: 'chat', field: 'primary', uid: 'src-a/m1' }]);
    expect(blocked.details?.embedProfileRefs).toEqual([{ profile: 'vision', field: 'modelUid', uid: 'src-a/m1' }]);

    const removed = await deleteSource(dataDir, 'src-a', { cascade: true });
    expect(removed.removed).toEqual({ models: 1, overrides: 1, roleRefs: 1, embedProfileRefs: 1 });
    const endpoints = readJson(dataDir, 'endpoints.json');
    expect(endpoints.endpoints.map((item: { id: string }) => item.id)).toEqual(['src-b']);
    expect(endpoints.roles.chat).toEqual({ fallback: 'src-b/m2' });
    expect(endpoints.embedProfiles.vision.modelUid).toBeUndefined();
    expect(endpoints.overrides).toEqual({ 'src-b/m2': { enabled: false } });
    expect(endpoints.ignoredUids).toEqual(['src-b/gone']);
    expect(readJson(dataDir, 'model-catalog.json')).toHaveProperty('src-b/m2');
    expect(readJson(dataDir, 'model-catalog.json')).not.toHaveProperty('src-a/m1');
    expect((await captureStoreError(deleteSource(dataDir, 'src-a'))).status).toBe(404);
  });

  it('protects manual catalog entries and self-healed quirks during discover merge', () => {
    const manualUid = 'src-a/manual-model';
    const autoUid = 'src-a/auto-model';
    const current = {
      [manualUid]: {
        ...autoEntry(manualUid),
        capabilities: { ...CAPS, vision: true, tools: false },
        quirks: { dropTopP: true },
        manual: true,
      },
      [autoUid]: { ...autoEntry(autoUid), quirks: { dropStreamOptions: true }, defaultParams: { temperature: 0.1 } },
      'src-a/stale-auto': autoEntry('src-a/stale-auto'),
      'src-b/other': autoEntry('src-b/other'),
    };
    const discovered: ModelCatalogEntry[] = [
      {
        uid: manualUid,
        endpointId: 'src-a',
        modelId: 'manual-model',
        capabilities: { ...CAPS },
        quirks: {},
        contextWindow: 128000,
        discoveredAt: '2026-02-02T00:00:00.000Z',
      },
      {
        uid: autoUid,
        endpointId: 'src-a',
        modelId: 'auto-model',
        capabilities: { ...CAPS },
        quirks: {},
        contextWindow: 64000,
        discoveredAt: '2026-02-02T00:00:00.000Z',
      },
      {
        uid: 'src-a/brand-new',
        endpointId: 'src-a',
        modelId: 'brand-new',
        capabilities: { ...CAPS, vision: true },
        quirks: {},
        discoveredAt: '2026-02-02T00:00:00.000Z',
      },
    ];

    const merged = mergeDiscoveredCatalog(current, discovered, { sourceId: 'src-a' });
    expect(merged.added).toBe(1);
    expect(merged.updated).toBe(2);
    expect(merged.protectedUids).toEqual([manualUid]);
    const manual = merged.next[manualUid] as Record<string, any>;
    expect(manual.capabilities.vision).toBe(true);
    expect(manual.capabilities.tools).toBe(false);
    expect(manual.quirks).toEqual({ dropTopP: true });
    expect(manual.contextWindow).toBe(128000);
    expect(manual.manual).toBe(true);
    const auto = merged.next[autoUid] as Record<string, any>;
    expect(auto.quirks).toEqual({ dropStreamOptions: true });
    expect(auto.defaultParams).toEqual({ temperature: 0.1 });
    expect(auto.contextWindow).toBe(64000);
    expect(merged.next['src-a/stale-auto']).toBeTruthy();
    expect(merged.next['src-b/other']).toBeTruthy();

    const pruned = mergeDiscoveredCatalog(current, discovered, { sourceId: 'src-a', prune: true });
    expect(pruned.removed).toEqual(['src-a/stale-auto']);
    expect(pruned.next['src-b/other']).toBeTruthy();
  });

  it('discovers models via injected fetch, protects manual entries, and never persists previews', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/manual-model': { ...autoEntry('src-a/manual-model'), capabilities: { ...CAPS, vision: true }, manual: true },
    });
    const catalogBefore = readText(dataDir, 'model-catalog.json');
    const endpointsBefore = readText(dataDir, 'endpoints.json');
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: 'manual-model' }, { id: 'new-model' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const preview = await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(preview.models.map((model) => model.uid).sort()).toEqual(['src-a/manual-model', 'src-a/new-model']);
    expect(preview.models.find((model) => model.uid === 'src-a/manual-model')?.manual).toBe(true);
    expect(preview.models.find((model) => model.uid === 'src-a/new-model')?.configured).toBe(false);
    expect(readText(dataDir, 'model-catalog.json')).toBe(catalogBefore);
    expect(readText(dataDir, 'endpoints.json')).toBe(endpointsBefore);

    const discovered = await discoverSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(discovered.added).toBe(1);
    expect(discovered.protectedUids).toEqual(['src-a/manual-model']);
    const catalog = readJson(dataDir, 'model-catalog.json');
    expect(catalog['src-a/manual-model'].capabilities.vision).toBe(true);
    expect(catalog['src-a/manual-model'].manual).toBe(true);
    expect(catalog['src-a/new-model'].manual).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'model-catalog.json.bak'))).toBe(true);

    const catalogAfterDiscover = readText(dataDir, 'model-catalog.json');
    const failingFetch: typeof fetch = async () => new Response('boom', { status: 500 });
    const failure = await captureStoreError(discoverSourceModels(dataDir, 'src-a', { fetchImpl: failingFetch }));
    expect(failure.status).toBe(502);
    expect(failure.message).toContain('Model discovery failed');
    expect(readText(dataDir, 'model-catalog.json')).toBe(catalogAfterDiscover);
  });

  it('reads/writes task roles and embedProfiles without touching the endpoints array', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints({ customTopLevel: 'keep-me' }));
    const endpointsArray = readJson(dataDir, 'endpoints.json').endpoints;

    const saved = await writeRoles(dataDir, {
      roles: {
        chat: {
          primary: 'src-a/not-discovered-yet',
          params: { temperature: 0.2, maxTokens: 128, reasoningEffort: 'low' },
        },
        asr: { primary: 'src-a/whisper-1' },
        judge: { primary: '' },
      },
      embedProfiles: {
        text: {
          id: 'text-profile',
          modality: 'text',
          modelUid: 'src-a/not-discovered-yet',
          dim: 768,
          mrl: true,
          hotDim: 512,
          coldDim: 256,
          coldType: 'float',
          queryPrefix: 'query: ',
          docPrefix: 'doc: ',
          maxTokens: 2048,
        },
      },
    });
    expect(saved.ok).toBe(true);
    expect(saved.roles.chat.primary).toBe('src-a/not-discovered-yet');
    expect(saved.roles.chat.params).toEqual({ temperature: 0.2, maxTokens: 128, reasoningEffort: 'low' });
    expect(saved.roles.asr).toEqual({ primary: 'src-a/whisper-1' });
    expect(saved.roles.judge).toEqual({});
    expect(saved.embedProfiles.text.modelUid).toBe('src-a/not-discovered-yet');

    const endpoints = readJson(dataDir, 'endpoints.json');
    expect(endpoints.endpoints).toEqual(endpointsArray);
    expect(endpoints.customTopLevel).toBe('keep-me');
    expect(endpoints.schemaVersion).toBe(MODEL_STORE_SCHEMA_VERSION);
    expect(readRoles(dataDir).warnings).toEqual([]);

    const cleared = await writeRoles(dataDir, { roles: {}, embedProfiles: {} });
    expect(cleared.roles).toEqual({});
    expect(readJson(dataDir, 'endpoints.json').embedProfiles).toEqual({});

    const invalidPayloads: Array<[string, Record<string, unknown>]> = [
      ['unknown role', { roles: { nope: { primary: 'src-a/m' } } }],
      ['bad params', { roles: { chat: { primary: 'src-a/m', params: { temperature: 3 } } } }],
      ['unknown endpoint', { roles: { chat: { primary: 'ghost/m' } } }],
      ['bad role field', { roles: { chat: { primary: 'src-a/m', bogus: 1 } } }],
      ['unknown top field', { roles: {}, extra: true }],
      ['missing roles', { embedProfiles: {} }],
    ];
    for (const [label, payload] of invalidPayloads) {
      expect((await captureStoreError(writeRoles(dataDir, payload))).status, label).toBe(400);
    }

    writeJson(
      dataDir,
      'endpoints.json',
      baseEndpoints({
        roles: { chat: { primary: 'ghost/missing-model' } },
        embedProfiles: { text: { modelUid: 'also-ghost/m' } },
      }),
    );
    expect(readRoles(dataDir).warnings).toEqual([
      { scope: 'role', role: 'chat', field: 'primary', uid: 'ghost/missing-model', reason: 'unknown-endpoint' },
      { scope: 'embedProfile', profile: 'text', field: 'modelUid', uid: 'also-ghost/m', reason: 'unknown-endpoint' },
    ]);
  });

  it('merges provider views with overrides and supports enable toggling plus full override replacement', async () => {
    const dataDir = makeDataDir();
    writeJson(
      dataDir,
      'endpoints.json',
      baseEndpoints({ overrides: { 'src-a/auto-model': { enabled: false, capabilities: { vision: true } } } }),
    );
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/auto-model': autoEntry('src-a/auto-model'),
      'src-a/manual-model': { ...autoEntry('src-a/manual-model'), manual: true },
      'ghost/orphan-model': autoEntry('ghost/orphan-model'),
    });

    const all = listProviders(dataDir);
    const auto = all.providers.find((provider) => provider.uid === 'src-a/auto-model');
    expect(auto?.enable).toBe(false);
    expect(auto?.effectiveEnabled).toBe(false);
    expect(auto?.capabilitySource).toBe('override');
    expect(auto?.capabilities.vision).toBe(false);
    expect(auto?.effectiveCapabilities.vision).toBe(true);
    expect(all.providers.find((provider) => provider.uid === 'ghost/orphan-model')?.orphan).toBe(true);
    expect(listProviders(dataDir, { source: 'src-a' }).providers).toHaveLength(2);
    expect(listProviders(dataDir, { enabled: false }).providers.map((item) => item.uid)).toEqual(['src-a/auto-model']);
    expect(listProviders(dataDir, { capability: 'vision' }).providers).toHaveLength(1);
    expect(captureSyncStoreError(() => listProviders(dataDir, { capability: 'nope' })).status).toBe(400);

    const enabled = await setProviderEnabled(dataDir, 'src-a/auto-model', true);
    expect(enabled.enable).toBe(true);
    expect(readJson(dataDir, 'endpoints.json').overrides['src-a/auto-model']).toEqual({ capabilities: { vision: true } });
    const disabled = await setProviderEnabled(dataDir, 'src-a/auto-model', false);
    expect(disabled.enable).toBe(false);
    expect(readJson(dataDir, 'endpoints.json').overrides['src-a/auto-model']).toEqual({
      enabled: false,
      capabilities: { vision: true },
    });
    expect((await captureStoreError(setProviderEnabled(dataDir, 'src-a/nope', false))).status).toBe(404);

    const replaced = await setProviderOverride(dataDir, 'src-a/auto-model', {
      quirks: { dropTopP: true },
      defaultParams: { temperature: 0.3 },
    });
    expect(replaced.quirks).toEqual({ dropTopP: true });
    expect(replaced.defaultParams).toEqual({ temperature: 0.3 });
    expect(readJson(dataDir, 'endpoints.json').overrides['src-a/auto-model']).toEqual({
      quirks: { dropTopP: true },
      defaultParams: { temperature: 0.3 },
    });
    await setProviderOverride(dataDir, 'src-a/auto-model', null);
    expect(readJson(dataDir, 'endpoints.json').overrides['src-a/auto-model']).toBeUndefined();
    expect((await captureStoreError(setProviderOverride(dataDir, 'src-a/auto-model', { enabled: 'yes' }))).status).toBe(400);

    const manual = await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: 'manual-2',
      entry: { capabilities: { vision: true, tools: false } },
    });
    expect(manual.manual).toBe(true);
    expect(manual.uid).toBe('src-a/manual-2');
    expect((await captureStoreError(addManualModel(dataDir, { sourceId: 'src-a', modelId: 'auto-model', entry: {} }))).status).toBe(409);
    const removed = await deleteModel(dataDir, 'src-a/manual-2');
    expect(removed.removed).toEqual({ catalog: 1, overrides: 0 });
    expect(removed.ignored).toBe(false);
    expect(getProvider(dataDir, 'src-a/manual-2')).toBeUndefined();
    expect(captureSyncStoreError(() => getProvider(dataDir, 'not-a-uid')).status).toBe(400);
  });

  it('deletes auto models into endpoints.json.ignoredUids, skips them on discover, and restores them', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/m1': autoEntry('src-a/m1'),
      'src-a/m2': autoEntry('src-a/m2'),
      'src-a/manual-model': { ...autoEntry('src-a/manual-model'), manual: true },
    });
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    expect(readIgnoredModelUids(dataDir)).toEqual([]);
    const removed = await deleteModel(dataDir, 'src-a/m1');
    expect(removed.ignored).toBe(true);
    expect(removed.removed).toEqual({ catalog: 1, overrides: 0 });
    expect(readJson(dataDir, 'model-catalog.json')['src-a/m1']).toBeUndefined();
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m1']);
    expect(fs.readdirSync(dataDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    await deleteModel(dataDir, 'src-a/m2');
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m1', 'src-a/m2']);
    expect(fs.existsSync(path.join(dataDir, 'endpoints.json.bak'))).toBe(true);

    const discovered = await discoverSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(discovered.added).toBe(1);
    const catalogAfterDiscover = readJson(dataDir, 'model-catalog.json');
    expect(catalogAfterDiscover['src-a/m1']).toBeUndefined();
    expect(catalogAfterDiscover['src-a/m2']).toBeUndefined();
    expect(catalogAfterDiscover['src-a/m3']).toBeTruthy();
    expect(catalogAfterDiscover['src-a/manual-model']).toBeTruthy();
    expect((await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch })).models.map((m) => m.uid).sort()).toEqual([
      'src-a/m3',
    ]);

    const restored = await restoreIgnoredModel(dataDir, 'src-a/m1');
    expect(restored).toEqual({ uid: 'src-a/m1', restored: true });
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m2']);
    expect((await captureStoreError(restoreIgnoredModel(dataDir, 'src-a/m1'))).status).toBe(404);
    await discoverSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(readJson(dataDir, 'model-catalog.json')['src-a/m1']).toBeTruthy();

    // 手动添加同名模型 = 用户明确要它：会从忽略清单移除。
    await deleteModel(dataDir, 'src-a/m1');
    const manualAgain = await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: 'm1',
      entry: { capabilities: { vision: true } },
    });
    expect(manualAgain.manual).toBe(true);
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m2']);

    // ignoredUids 损坏时按空处理，之后写入会修复成合法数组。
    writeJson(dataDir, 'endpoints.json', { ...baseEndpoints(), ignoredUids: 'broken' });
    expect(readIgnoredModelUids(dataDir)).toEqual([]);
    await deleteModel(dataDir, 'src-a/m3');
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m3']);
  });

  it('accepts provider-specific reasoningEffort strings with length/format validation', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    writeJson(dataDir, 'model-catalog.json', {});

    const manual = await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: 'thinking-model',
      entry: { defaultParams: { reasoningEffort: 'ultra' } },
    });
    expect(manual.defaultParams).toEqual({ reasoningEffort: 'ultra' });

    const roles = await writeRoles(dataDir, {
      roles: { chat: { primary: 'src-a/thinking-model', params: { reasoningEffort: 'minimal' } } },
      embedProfiles: {},
    });
    expect(roles.roles.chat?.params?.reasoningEffort).toBe('minimal');
    expect(readRoles(dataDir).roles.chat?.params?.reasoningEffort).toBe('minimal');

    for (const bad of ['', '   ', 3, null, 'x'.repeat(33)]) {
      const err = await captureStoreError(
        addManualModel(dataDir, {
          sourceId: 'src-a',
          modelId: 'bad-model-' + String(bad).length,
          entry: { defaultParams: { reasoningEffort: bad } },
        }),
      );
      expect(err.status, String(bad)).toBe(400);
    }
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/legacy': { ...autoEntry('src-a/legacy'), defaultParams: { reasoningEffort: 'x'.repeat(64) } },
    });
    expect(getProvider(dataDir, 'src-a/legacy')?.defaultParams).toBeUndefined();
  });

  it('reads only the two model-store files and masks secrets in the aggregate view', () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', {
      ...baseEndpoints(),
      endpoints: [
        {
          id: 'src-a',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-secret',
          headers: { Authorization: 'Bearer secret', 'X-Org': 'kenshio' },
        },
      ],
      overrides: { 'src-a/m': { enabled: false } },
      ignoredUids: ['src-a/gone'],
    });
    writeJson(dataDir, 'model-catalog.json', { 'src-a/m': autoEntry('src-a/m') });

    const view = readModelsView(dataDir) as {
      endpoints: { endpoints: Array<Record<string, unknown>> };
      catalog: Record<string, unknown>;
      overrides: Record<string, unknown>;
    };
    expect(view.catalog['src-a/m']).toBeTruthy();
    expect(view.overrides['src-a/m']).toEqual({ enabled: false });
    expect(view.endpoints.endpoints[0].apiKey).toBe(MASKED_SECRET);
    expect(view.endpoints.endpoints[0].headers).toEqual({ Authorization: MASKED_SECRET, 'X-Org': 'kenshio' });
    expect(JSON.stringify(view)).not.toContain('sk-secret');
  });

  it('reports an unreadable store path and refuses to treat it as an empty catalog', () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    fs.mkdirSync(path.join(dataDir, 'model-catalog.json'));

    expect(findCorruptModelStoreFiles(dataDir)).toEqual(['model-catalog.json']);
    expect(captureSyncStoreError(() => readModelsView(dataDir))).toMatchObject({
      status: 500,
      details: { corruptFiles: ['model-catalog.json'] },
    });
  });

  it('rejects reads/writes when either of the two store files is corrupted instead of treating it as empty', async () => {
    const cases: Array<{ name: 'endpoints.json' | 'model-catalog.json'; content: string }> = [
      { name: 'endpoints.json', content: '{ broken' },
      { name: 'model-catalog.json', content: '[]' },
    ];
    for (const { name, content } of cases) {
      const dataDir = makeDataDir();
      writeJson(dataDir, 'endpoints.json', baseEndpoints());
      writeJson(dataDir, 'model-catalog.json', {});
      fs.writeFileSync(path.join(dataDir, name), content, 'utf8');
      expect(findCorruptModelStoreFiles(dataDir)).toEqual([name]);

      for (const read of [
        () => listSources(dataDir),
        () => listProviders(dataDir),
        () => readRoles(dataDir),
        () => getSource(dataDir, 'src-a'),
      ]) {
        const err = captureSyncStoreError(read);
        expect(err.status).toBe(500);
        expect(err.details?.corruptFiles).toEqual([name]);
      }
      for (const write of [
        createSource(dataDir, { id: 'new-src', protocol: 'openai', baseUrl: 'https://x.example.com/v1' }),
        setProviderEnabled(dataDir, 'src-a/m', false),
        addManualModel(dataDir, { sourceId: 'src-a', modelId: 'm' }),
        writeRoles(dataDir, { roles: {} }),
      ]) {
        const err = await captureStoreError(write);
        expect(err.status).toBe(500);
        expect(err.details?.corruptFiles).toEqual([name]);
      }
      expect(fs.readFileSync(path.join(dataDir, name), 'utf8')).toBe(content);
      expect(fs.existsSync(path.join(dataDir, `${name}.bak`))).toBe(false);
      const other = name === 'endpoints.json' ? 'model-catalog.json' : 'endpoints.json';
      expect(fs.readFileSync(path.join(dataDir, other), 'utf8').length).toBeGreaterThan(0);
    }
  });
});
