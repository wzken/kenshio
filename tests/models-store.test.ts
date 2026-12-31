import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_STORE_SCHEMA_VERSION, ModelStoreError as ModelsStoreError } from '../src/plugins/llm-router/catalog.ts';
import { MASKED_SECRET } from '../src/plugins/llm-router/models/secrets.ts';
import {
  readEndpointsConfigForView, readIgnoredModelUids, readModelsView, writeEndpointsConfig, writeStoreFiles,
} from '../src/plugins/llm-router/models/store.ts';
import { listSourceModels, previewSourceModels } from '../src/plugins/llm-router/models/discovery.ts';
import { createSource, deleteSource, getSource, listSources, updateSource } from '../src/plugins/llm-router/models/sources.ts';
import {
  addManualModel, deleteModel, getProvider, listProviders, restoreIgnoredModel, setProviderEnabled, setProviderOverride,
} from '../src/plugins/llm-router/models/providers.ts';
import { patchChatPrimary, patchRoles, readRoles, writeRoles } from '../src/plugins/llm-router/models/roles.ts';
import { forall } from './helpers/property.ts';

/**
 * 双文件模型存储：endpoints.json + model-catalog.json。
 *
 * 覆盖 source/provider CRUD、覆写与忽略清单内嵌、手动条目保护、
 * 探测预览、候选手动添加、角色读写、损坏文件保护。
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

  it.each([false, true])('restores both model files after a partial write (existing endpoints: %s)', (exists) => {
    const dataDir = makeDataDir();
    const endpoints = path.join(dataDir, 'endpoints.json');
    const catalog = path.join(dataDir, 'model-catalog.json');
    const oldEndpoints = '{"endpoints": []}\n';
    const oldCatalog = '{}\n';
    if (exists) fs.writeFileSync(endpoints, oldEndpoints);
    fs.writeFileSync(catalog, oldCatalog);
    const rename = fs.renameSync;
    const failingRename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === catalog) throw new Error('test catalog write failure');
      rename(from, to);
    });
    try {
      expect(() => writeStoreFiles(dataDir, [
        { name: 'endpoints.json', value: { generation: 'new' } },
        { name: 'model-catalog.json', value: { generation: 'new' } },
      ])).toThrow('test catalog write failure');
      expect(fs.existsSync(endpoints)).toBe(exists);
      if (exists) expect(fs.readFileSync(endpoints, 'utf8')).toBe(oldEndpoints);
      expect(fs.readFileSync(catalog, 'utf8')).toBe(oldCatalog);
    } finally {
      failingRename.mockRestore();
    }
  });

  it('restores the original bytes and file presence regardless of write order and failure point', () => {
    forall('model store writes are atomic across both files', (rng) => ({
      reverse: rng.bool(),
      failureIndex: rng.pick([0, 1, undefined]),
      previous: [0, 1].map(() => rng.bool() ? `${rng.pick([' ', '\n', '\t'])}${JSON.stringify({
        generation: rng.string('abcdef012345', 1, 16),
      })}\n` : undefined),
      generation: rng.int(1, 10_000),
    }), ({ reverse, failureIndex, previous, generation }) => {
      const dataDir = makeDataDir();
      const names = ['endpoints.json', 'model-catalog.json'] as const;
      const order = reverse ? [...names].reverse() : [...names];
      const files = names.map((name) => path.join(dataDir, name));
      files.forEach((file, index) => {
        const content = previous[index];
        if (content !== undefined) fs.writeFileSync(file, content);
      });
      const writes = order.map((name) => ({ name, value: { generation, name } }));
      const failureTarget = failureIndex === undefined ? undefined : path.join(dataDir, order[failureIndex]!);
      const rename = fs.renameSync;
      const failingRename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === failureTarget) throw new Error('test model store rename failure');
        rename(from, to);
      });
      try {
        if (failureTarget === undefined) {
          writeStoreFiles(dataDir, writes);
          expect(names.map((name) => readJson(dataDir, name))).toEqual(names.map((name) => ({ generation, name })));
        } else {
          expect(() => writeStoreFiles(dataDir, writes)).toThrow('test model store rename failure');
          expect(files.map((file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined)).toEqual(previous);
        }
      } finally {
        failingRename.mockRestore();
      }
    }, { runs: 32 });
  });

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

  it('returns an unsaved empty current configuration on first read and round-trips it unchanged', async () => {
    const dataDir = makeDataDir();
    const view = readEndpointsConfigForView(dataDir);
    expect(view).toEqual(baseEndpoints({ endpoints: [] }));
    expect(fs.readdirSync(dataDir)).toEqual([]);
    await writeEndpointsConfig(dataDir, view);
    const before = readText(dataDir, 'endpoints.json');
    expect(readModelsView(dataDir)).toEqual({ endpoints: view, catalog: {}, overrides: {} });
    expect(readText(dataDir, 'endpoints.json')).toBe(before);
    expect(fs.readdirSync(dataDir)).toEqual(['endpoints.json']);
  });

  it('rejects incomplete and obsolete full saves and source switches without changing the current store', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    const before = readText(dataDir, 'endpoints.json');
    for (const input of [
      { endpoints: [] }, baseEndpoints({ schemaVersion: 2 }), baseEndpoints({ schemaVersion: 4 }),
      baseEndpoints({ overrides: undefined }), baseEndpoints({ ignoredUids: undefined }),
      baseEndpoints({ overrides: { 'src-a/m': { enable: false } } }),
      baseEndpoints({ roles: { chat: { model: 'src-a/m' } } }),
      baseEndpoints({ embedProfiles: { text: { modelUid: 'src-a/m' } } }),
    ]) await expect(writeEndpointsConfig(dataDir, input)).rejects.toMatchObject({ status: 400 });
    await expect(updateSource(dataDir, 'src-a', { enable: false })).rejects.toMatchObject({ status: 400 });
    expect(readText(dataDir, 'endpoints.json')).toBe(before);
    expect(fs.readdirSync(dataDir)).toEqual(['endpoints.json']);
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
    expect(created.apiKey).toBe(MASKED_SECRET);
    expect(created.headers).toEqual({ Authorization: MASKED_SECRET, 'X-Org': 'kenshio' });
    expect(created.modelCount).toBe(0);
    expect(listSources(dataDir)[0].apiKey).toBe(MASKED_SECRET);
    expect(JSON.stringify(listSources(dataDir))).not.toContain('header-secret');

    const onDisk = readJson(dataDir, 'endpoints.json');
    expect(onDisk.endpoints[0].apiKey).toBe('sk-secret-1');
    expect(onDisk.endpoints[0].headers.Authorization).toBe('Bearer header-secret');
    expect(onDisk.schemaVersion).toBe(MODEL_STORE_SCHEMA_VERSION);

    const updated = await updateSource(dataDir, 'src-a', {
      apiKey: MASKED_SECRET,
      baseUrl: 'https://api.example.com/v2',
      enabled: false,
      headers: { ...created.headers, 'X-Org': 'kenshio-2' },
    });
    expect(updated.source.apiKey).toBe(MASKED_SECRET);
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

  it('keeps saved endpoint credentials through masked configuration and source edits', async () => {
    const dataDir = makeDataDir();
    const baseUrl = 'https://example-user:fake-fixture-password@api.example.com/v1';
    const endpoint = {
      id: 'src-a', protocol: 'openai', baseUrl, accessToken: 'example-access-token',
      headers: {
        'x-goog-api-key': 'example-google-key', 'api-key': 'example-provider-key',
        apikey: 'example-compact-key', 'x-vendor-api-key': 'example-vendor-key',
        'x-credential': 'example-credential', 'x-session': 'example-session', 'X-Org': 'kenshio',
      },
    };
    await writeEndpointsConfig(dataDir, baseEndpoints({ endpoints: [endpoint] }));
    await addManualModel(dataDir, { sourceId: 'src-a', modelId: 'test-model', entry: {} });

    const view = readEndpointsConfigForView(dataDir) as { endpoints: Array<typeof endpoint> };
    const masked = view.endpoints[0];
    const source = getSource(dataDir, 'src-a')!;
    const provider = getProvider(dataDir, 'src-a/test-model')!;
    expect(source.baseUrl).toBe(masked.baseUrl);
    expect(provider.baseUrl).toBe(masked.baseUrl);
    expect(decodeURIComponent(new URL(masked.baseUrl).username)).toBe(MASKED_SECRET);
    expect(new URL(masked.baseUrl).password).toBe('');
    expect(masked.accessToken).toBe(MASKED_SECRET);
    expect(Object.values(masked.headers)).toEqual([...Array(6).fill(MASKED_SECRET), 'kenshio']);

    await writeEndpointsConfig(dataDir, view);
    await updateSource(dataDir, 'src-a', { baseUrl: source.baseUrl, headers: source.headers });
    expect(readJson(dataDir, 'endpoints.json').endpoints[0]).toEqual(endpoint);
    const changed = new URL(source.baseUrl);
    changed.hostname = 'other.example.com';
    await expect(updateSource(dataDir, 'src-a', { baseUrl: changed.href })).rejects.toMatchObject({ status: 400 });
    await expect(writeEndpointsConfig(dataDir, {
      ...view, endpoints: [{ ...masked, id: 'src-b' }],
    })).rejects.toMatchObject({ status: 400 });
    expect(readJson(dataDir, 'endpoints.json').endpoints[0]).toEqual(endpoint);
  });

  it('writes model-store endpoint files and backups with owner-only POSIX modes', async () => {
    const dataDir = makeDataDir();
    const endpointPath = path.join(dataDir, 'endpoints.json');
    const backupPath = `${endpointPath}.bak`;
    await writeEndpointsConfig(dataDir, baseEndpoints());
    if (process.platform !== 'win32') {
      fs.chmodSync(endpointPath, 0o644);
      fs.writeFileSync(backupPath, '{}', { mode: 0o644 });
    }
    await updateSource(dataDir, 'src-a', { label: 'Private endpoint' });
    expect(readJson(dataDir, 'endpoints.json.bak')).toEqual(baseEndpoints());
    if (process.platform !== 'win32') {
      expect(fs.statSync(endpointPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['openai', 'anthropic', 'gemini', 'ollama'])('bounds %s discovery and disables redirects', async (protocol) => {
    const dataDir = makeDataDir();
    await createSource(dataDir, { id: 'src-a', protocol, baseUrl: 'https://api.example.com/v1' });
    const cancel = vi.fn();
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
      },
      cancel,
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(oversized));
    await expect(previewSourceModels(dataDir, 'src-a', { fetchImpl })).rejects.toMatchObject({ status: 502 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('redacts configured authentication values from discovery errors', async () => {
    const dataDir = makeDataDir();
    const credentials = ['sampleaccessvalue', 'zbq53', 'samplepasswordvalue'];
    await writeEndpointsConfig(dataDir, baseEndpoints({ endpoints: [{
      id: 'src-a', protocol: 'gemini', baseUrl: `https://sampleuser:${credentials[2]}@api.example.com/v1`,
      accessToken: credentials[0], headers: { 'x-goog-api-key': credentials[1] },
    }] }));
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error(`Transport failure ${credentials.join(', ')}`));
    const error = await captureStoreError(previewSourceModels(dataDir, 'src-a', { fetchImpl }));
    expect(error.status).toBe(502);
    expect(error.message).toContain('Transport failure');
    for (const credential of credentials) expect(error.message).not.toContain(credential);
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
      updated: { catalog: 1, overrides: 1, roles: 1, embedProfiles: 1, ignored: 1 },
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

  it('previews upstream metadata without changing manual entries or the catalog', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    const manualUid = 'src-a/manual-model';
    const autoUid = 'src-a/auto-model';
    writeJson(dataDir, 'model-catalog.json', {
      [manualUid]: {
        ...autoEntry(manualUid),
        capabilities: { ...CAPS, vision: true, tools: false },
        quirks: { dropTopP: true },
        manual: true,
      },
      [autoUid]: {
        ...autoEntry(autoUid),
        quirks: { dropStreamOptions: true },
        defaultParams: { temperature: 0.1 },
      },
    });
    const catalogBefore = readText(dataDir, 'model-catalog.json');
    const endpointsBefore = readText(dataDir, 'endpoints.json');
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'manual-model', context_length: 128000 },
            { id: 'auto-model', context_length: 64000 },
            { id: 'brand-new' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const preview = await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(preview.models.map((model) => model.uid)).toEqual([
      'src-a/auto-model',
      'src-a/brand-new',
      'src-a/manual-model',
    ]);
    expect(preview.models.find((model) => model.uid === manualUid)).toMatchObject({
      capabilities: expect.objectContaining({ vision: true, tools: false }),
      quirks: { dropTopP: true },
      contextLength: 128000,
      manual: true,
      configured: true,
    });
    const auto = preview.models.find((model) => model.uid === autoUid)!;
    expect(auto.quirks).toEqual({ dropStreamOptions: true });
    expect(auto.contextLength).toBe(64000);
    expect(preview.models.find((model) => model.uid === 'src-a/brand-new')?.configured).toBe(false);
    expect(readText(dataDir, 'model-catalog.json')).toBe(catalogBefore);
    expect(readText(dataDir, 'endpoints.json')).toBe(endpointsBefore);
  });

  it('previews models via injected fetch and leaves the store untouched on failure', async () => {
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

    const failingFetch: typeof fetch = async () => new Response('boom', { status: 500 });
    const failure = await captureStoreError(
      previewSourceModels(dataDir, 'src-a', { fetchImpl: failingFetch }),
    );
    expect(failure.status).toBe(502);
    expect(failure.message).toContain('Model discovery failed');
    expect(readText(dataDir, 'model-catalog.json')).toBe(catalogBefore);
    expect(readText(dataDir, 'endpoints.json')).toBe(endpointsBefore);
  });

  it('adds a preview candidate with upstream metadata, stays idempotent, and restores it after deletion', async () => {
    const dataDir = makeDataDir();
    writeJson(dataDir, 'endpoints.json', baseEndpoints());
    writeJson(dataDir, 'model-catalog.json', {
      'src-a/manual-model': {
        ...autoEntry('src-a/manual-model'),
        contextWindow: 9999,
        maxOutputTokens: 111,
        supportedParameters: ['manual_parameter'],
        reasoningLevels: ['manual_level'],
        modalities: ['text'],
        manual: true,
      },
    });
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'manual-model',
              context_length: 262144,
              max_output_tokens: 32768,
              supported_parameters: ['tools', 'response_format'],
              reasoning_levels: ['low', 'high'],
              architecture: { input_modalities: ['text', 'image'] },
            },
            {
              id: 'brand-new-model',
              context_window: 131072,
              max_completion_tokens: 8192,
              supported_parameters: ['tools', 'reasoning'],
              supported_reasoning_efforts: ['minimal', 'medium'],
              modalities: ['text', 'image'],
              capabilities: { vision: true, tools: true, reasoning: true },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const preview = await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    const previewNew = preview.models.find((model) => model.uid === 'src-a/brand-new-model')!;
    expect(previewNew).toMatchObject({
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
      configured: false,
    });
    const previewManual = preview.models.find((model) => model.uid === 'src-a/manual-model')!;
    expect(previewManual).toMatchObject({
      contextLength: 9999,
      maxOutputTokens: 111,
      supportedParameters: ['manual_parameter'],
      reasoningLevels: ['manual_level'],
      modalities: ['text'],
      manual: true,
    });

    const entry = {
      capabilities: previewNew.capabilities,
      contextWindow: previewNew.contextLength,
      maxOutputTokens: previewNew.maxOutputTokens,
      supportedParameters: previewNew.supportedParameters,
      reasoningLevels: previewNew.reasoningLevels,
      modalities: previewNew.modalities,
    };
    const added = await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: previewNew.model,
      entry,
    });
    expect(added).toMatchObject({
      uid: 'src-a/brand-new-model',
      manual: true,
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
      capabilities: expect.objectContaining({ vision: true, tools: true, reasoning: true }),
    });
    const catalog = readJson(dataDir, 'model-catalog.json');
    expect(catalog['src-a/brand-new-model']).toMatchObject({
      contextWindow: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
    });

    await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: previewNew.model,
      entry,
    });
    expect(Object.keys(readJson(dataDir, 'model-catalog.json'))).toEqual([
      'src-a/manual-model',
      'src-a/brand-new-model',
    ]);
    expect(catalog['src-a/manual-model']).toMatchObject({
      contextWindow: 9999,
      maxOutputTokens: 111,
      supportedParameters: ['manual_parameter'],
      reasoningLevels: ['manual_level'],
      modalities: ['text'],
    });

    const listed = listSourceModels(dataDir, 'src-a').models.find(
      (model) => model.uid === 'src-a/brand-new-model',
    )!;
    expect(listed).toMatchObject({
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
    });
    const provider = getProvider(dataDir, 'src-a/brand-new-model')!;
    expect(provider).toMatchObject({
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
      capabilities: expect.objectContaining({ vision: true, tools: true, reasoning: true }),
    });
    const metadata = listProviders(dataDir).modelMetadata['src-a/brand-new-model'];
    expect(metadata).toMatchObject({
      contextLength: 131072,
      maxOutputTokens: 8192,
      supportedParameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'medium'],
      modalities: ['text', 'image'],
    });

    await deleteModel(dataDir, 'src-a/brand-new-model');
    const afterDelete = await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch });
    expect(afterDelete.models.find((model) => model.uid === 'src-a/brand-new-model')).toMatchObject({
      configured: false,
      manual: false,
    });
  });

  it('serializes create-only inserts without overwriting a manual or discovered model', async () => {
    const dir = makeDataDir();
    writeJson(dir, 'endpoints.json', baseEndpoints());
    writeJson(dir, 'model-catalog.json', { 'src-a/auto': autoEntry('src-a/auto') });
    const input = { sourceId: 'src-a', modelId: 'new', createOnly: true };
    const results = await Promise.allSettled([128, 256].map((contextWindow) =>
      addManualModel(dir, { ...input, entry: { contextWindow } })));
    expect(results).toMatchObject([
      { status: 'fulfilled', value: { contextLength: 128 } },
      { status: 'rejected', reason: { status: 409 } },
    ]);
    const before = readText(dir, 'model-catalog.json');
    await expect(addManualModel(dir, { ...input, modelId: 'auto' })).rejects.toMatchObject({ status: 409 });
    await expect(addManualModel(dir, { ...input, createOnly: 'true' })).rejects.toMatchObject({ status: 400 });
    expect(readText(dir, 'model-catalog.json')).toBe(before);
    expect(before).not.toContain('createOnly');
    expect(getProvider(dir, 'src-a/new')?.contextLength).toBe(128);
    await expect(addManualModel(dir, { sourceId: 'src-a', modelId: 'new', entry: { contextWindow: 512 } }))
      .resolves.toMatchObject({ contextLength: 512 });
  });

  it('compares chat primary inside the queue, retaining other settings and dropping only a duplicate fallback', async () => {
    const dir = makeDataDir();
    const config = baseEndpoints({
      endpoints: [{ id: 'src-a', protocol: 'openai', baseUrl: 'https://example.com', apiKey: 'private-key' }],
      embedProfiles: { text: {
        id: 'text', modality: 'text', modelUid: 'src-a/vector', dim: 128, hotDim: 128, coldDim: 64,
        mrl: true, coldType: 'float', queryPrefix: '', docPrefix: '', maxTokens: 512,
      } },
      ignoredUids: ['src-a/ignored'],
    });
    writeJson(dir, 'endpoints.json', config);
    const primary = 'src-a/one';
    const fallback = 'src-a/two';
    writeJson(dir, 'model-catalog.json', { [primary]: autoEntry(primary), [fallback]: autoEntry(fallback) });
    const params = { temperature: 0.4 };
    const judge = { primary: 'src-a/judge' };
    const results = await Promise.allSettled([
      writeRoles(dir, { roles: { chat: { params, fallback }, judge } }),
      patchChatPrimary(dir, { primary, expectedPrimary: null }),
      patchChatPrimary(dir, { primary: fallback, expectedPrimary: null }),
    ]);
    const roles = { chat: { params, fallback, primary }, judge };
    expect(results).toMatchObject([
      { status: 'fulfilled' },
      { status: 'fulfilled', value: { ok: true, roles, embedProfiles: config.embedProfiles, warnings: [] } },
      { status: 'rejected', reason: { status: 409 } },
    ]);
    expect(JSON.stringify(results)).not.toContain('private-key');
    expect(readJson(dir, 'endpoints.json')).toEqual({ ...config, roles });
    const saved = await patchChatPrimary(dir, { primary: fallback, expectedPrimary: primary });
    expect(saved.roles).toEqual({ chat: { params, primary: fallback }, judge });
  });

  it('rejects malformed patches, missing or unsuitable chat models, and an earlier queued disable', async () => {
    const dir = makeDataDir();
    writeJson(dir, 'endpoints.json', baseEndpoints({
      endpoints: [
        { id: 'src-a', protocol: 'openai', baseUrl: 'https://example.com' },
        { id: 'off', protocol: 'openai', baseUrl: 'https://example.com', enabled: false },
        { id: 'local', protocol: 'builtin', baseUrl: '' },
      ],
      overrides: { 'src-a/judge': { capabilities: { decision: true } } },
    }));
    const primary = 'src-a/chat';
    const invalid = ['off/chat', 'local/chat', 'orphan/chat', 'src-a/judge', 'src-a/vector'];
    writeJson(dir, 'model-catalog.json', Object.fromEntries([primary, ...invalid].map((uid) =>
      [uid, autoEntry(uid, { capabilities: { ...CAPS, embedding: uid === 'src-a/vector' } })])));
    const before = readText(dir, 'endpoints.json');
    for (const payload of [
      { primary }, { primary, expectedPrimary: false }, { primary, expectedPrimary: null, roles: {} },
      ...[null, 'invalid', ...invalid].map((uid) => ({ primary: uid, expectedPrimary: null })),
    ]) {
      await expect(patchChatPrimary(dir, payload)).rejects.toMatchObject({ status: 400 });
    }
    await expect(patchChatPrimary(dir, { primary: 'src-a/missing', expectedPrimary: null }))
      .rejects.toMatchObject({ status: 404 });
    expect(readText(dir, 'endpoints.json')).toBe(before);
    expect(fs.existsSync(path.join(dir, 'endpoints.json.bak'))).toBe(false);
    await Promise.all([
      setProviderEnabled(dir, primary, false),
      expect(patchChatPrimary(dir, { primary, expectedPrimary: null })).rejects.toMatchObject({ status: 400 }),
    ]);
    expect(readRoles(dir).roles).toEqual({});
  });

  it('merges disjoint queued patches, compares entire routes, and commits all changes or none', async () => {
    const dir = makeDataDir();
    const primary = 'src-a/one';
    const fallback = 'src-a/two';
    const chat = { primary, params: { temperature: 0.4 } };
    const untouched = { embed_text: { primary: 'src-a/vector' }, judge: { fallback: 'ghost/lost', params: {} } };
    const config = baseEndpoints({
      endpoints: [{ id: 'src-a', protocol: 'openai', baseUrl: 'https://example.com', apiKey: 'private-key' }],
      roles: { ...untouched, chat, asr: { primary: 'ghost/old' } },
      embedProfiles: { text: {
        id: 'text', modality: 'text', modelUid: 'src-a/vector', dim: 128, hotDim: 128, coldDim: 64,
        mrl: true, coldType: 'float', queryPrefix: '', docPrefix: '', maxTokens: 512,
      } },
      ignoredUids: ['src-a/ignored'],
    });
    writeJson(dir, 'endpoints.json', config);
    writeJson(dir, 'model-catalog.json', { [primary]: autoEntry(primary), [fallback]: autoEntry(fallback) });
    const next = { ...chat, fallback };
    const results = await Promise.allSettled([
      patchRoles(dir, { changes: { chat: { expected: { params: chat.params, primary }, next } } }),
      patchRoles(dir, { changes: {
        coding: { expected: null, next: { fallback } }, asr: { expected: { primary: 'ghost/old' }, next: null },
      } }),
      patchRoles(dir, { changes: { judge: { expected: untouched.judge, next: null }, chat: { expected: chat, next: null } } }),
      patchRoles(dir, { changes: { chat: { expected: { primary, fallback }, next: null } } }),
    ]);
    const roles = { ...untouched, chat: next, coding: { fallback } };
    expect(results).toMatchObject([
      { status: 'fulfilled' },
      { status: 'fulfilled', value: { ok: true, roles, embedProfiles: config.embedProfiles, warnings: [{ role: 'judge' }] } },
      { status: 'rejected', reason: { status: 409, details: { role: 'chat' } } },
      { status: 'rejected', reason: { status: 409 } },
    ]);
    expect(JSON.stringify(results)).not.toContain('private-key');
    expect(readJson(dir, 'endpoints.json')).toEqual({ ...config, roles });
  });

  it('checks patch shape, active sources and effective role capabilities before writing', async () => {
    const dir = makeDataDir();
    const primary = 'src-a/chat';
    writeJson(dir, 'endpoints.json', baseEndpoints({
      endpoints: [
        { id: 'src-a', protocol: 'openai', baseUrl: 'https://example.com' },
        { id: 'off', protocol: 'openai', baseUrl: 'https://example.com', enabled: false },
        { id: 'local', protocol: 'builtin', baseUrl: '' },
        { id: 'alt', protocol: 'anthropic', baseUrl: 'https://example.com' },
      ],
      overrides: {
        'src-a/judge': { capabilities: { decision: true } }, 'alt/judge': { capabilities: { decision: true } },
        'src-a/vision': { capabilities: { vision: true } }, 'src-a/vector': { capabilities: { embedding: true } },
      },
    }));
    const invalid = ['off/chat', 'local/chat', 'ghost/chat', 'src-a/judge', 'src-a/vector'];
    writeJson(dir, 'model-catalog.json', Object.fromEntries(
      [primary, 'src-a/vision', 'alt/chat', 'alt/judge', ...invalid].map((uid) => [uid, autoEntry(uid)]),
    ));
    const before = readText(dir, 'endpoints.json');
    const create = (fallback: string) => ({ expected: null, next: { fallback } });
    for (const changes of [
      {}, { embed_text: create(primary) }, { embed_vision: create(primary) }, { unknown: create(primary) },
      { chat: { expected: null } }, { chat: { next: null } }, { chat: { ...create(primary), extra: true } },
      { chat: { expected: [], next: null } }, { chat: { expected: null, next: { params: { temperature: 3 } } } },
      { chat: { expected: null, next: { primary, fallback: ` ${primary} ` } } },
      { distill: create(primary), vision: create(primary) }, { asr: create('alt/chat') }, { judge: create('alt/judge') },
      ...invalid.map((uid) => ({ chat: create(uid) })),
    ]) {
      await expect(patchRoles(dir, { changes })).rejects.toMatchObject({ status: 400 });
    }
    await expect(patchRoles(dir, { changes: { chat: create(primary) }, roles: {} })).rejects.toMatchObject({ status: 400 });
    await expect(patchRoles(dir, { changes: { coding: create('src-a/missing') } })).rejects.toMatchObject({ status: 404 });
    expect(readText(dir, 'endpoints.json')).toBe(before);
    expect(fs.existsSync(path.join(dir, 'endpoints.json.bak'))).toBe(false);
    await Promise.all([
      setProviderEnabled(dir, primary, false),
      expect(patchRoles(dir, { changes: { chat: create(primary) } })).rejects.toMatchObject({ status: 400 }),
    ]);
    const saved = await patchRoles(dir, { changes: {
      vision: create('src-a/vision'), judge: create('src-a/judge'), asr: create('src-a/vision'), distill: create('alt/chat'),
    } });
    expect(saved.roles).toEqual({
      vision: { fallback: 'src-a/vision' }, judge: { fallback: 'src-a/judge' },
      asr: { fallback: 'src-a/vision' }, distill: { fallback: 'alt/chat' },
    });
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
        embedProfiles: { text: { ...saved.embedProfiles.text, modelUid: 'also-ghost/m' } },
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
    expect(auto?.enabled).toBe(false);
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
    expect(enabled.enabled).toBe(true);
    expect(readJson(dataDir, 'endpoints.json').overrides['src-a/auto-model']).toEqual({ capabilities: { vision: true } });
    const disabled = await setProviderEnabled(dataDir, 'src-a/auto-model', false);
    expect(disabled.enabled).toBe(false);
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

  it('excludes deleted legacy auto models from previews and lets manual re-add clear the ignore', async () => {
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

    expect((await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch })).models.map((m) => m.uid).sort()).toEqual([
      'src-a/m3',
    ]);

    const restored = await restoreIgnoredModel(dataDir, 'src-a/m1');
    expect(restored).toEqual({ uid: 'src-a/m1', restored: true });
    expect(readIgnoredModelUids(dataDir)).toEqual(['src-a/m2']);
    expect((await captureStoreError(restoreIgnoredModel(dataDir, 'src-a/m1'))).status).toBe(404);
    expect(
      (await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch })).models.find(
        (model) => model.uid === 'src-a/m1',
      ),
    ).toMatchObject({ configured: false, manual: false });

    // 手动添加同名模型 = 用户明确要它：会从忽略清单移除。
    const manualAgain = await addManualModel(dataDir, {
      sourceId: 'src-a',
      modelId: 'm2',
      entry: { capabilities: { vision: true } },
    });
    expect(manualAgain.manual).toBe(true);
    expect(readIgnoredModelUids(dataDir)).toEqual([]);
    expect(
      (await previewSourceModels(dataDir, 'src-a', { fetchImpl: mockFetch })).models.find(
        (model) => model.uid === 'src-a/m2',
      ),
    ).toMatchObject({ configured: true, manual: true });

    // 损坏的忽略清单必须阻止两份文件的修改。
    writeJson(dataDir, 'model-catalog.json', {
      ...readJson(dataDir, 'model-catalog.json'),
      'src-a/m3': autoEntry('src-a/m3'),
    });
    writeJson(dataDir, 'endpoints.json', { ...baseEndpoints(), ignoredUids: 'broken' });
    const before = readText(dataDir, 'model-catalog.json');
    expect(() => readIgnoredModelUids(dataDir)).toThrow(/endpoints.json/);
    await expect(deleteModel(dataDir, 'src-a/m3')).rejects.toMatchObject({ status: 500 });
    expect(readText(dataDir, 'model-catalog.json')).toBe(before);
    expect(readJson(dataDir, 'endpoints.json').ignoredUids).toBe('broken');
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
    expect(() => getProvider(dataDir, 'src-a/legacy')).toThrow(/model-catalog.json/);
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

    expect(captureSyncStoreError(() => readModelsView(dataDir))).toMatchObject({
      status: 500,
      details: { corruptFiles: ['model-catalog.json'] },
    });
  });

  it('rejects reads/writes when either of the two store files is corrupted instead of treating it as empty', async () => {
    const cases: Array<{ name: 'endpoints.json' | 'model-catalog.json'; content: string }> = [
      { name: 'endpoints.json', content: '{ broken' },
      { name: 'model-catalog.json', content: '[]' },
      { name: 'endpoints.json', content: JSON.stringify({ endpoints: [] }) },
      { name: 'endpoints.json', content: JSON.stringify(baseEndpoints({ schemaVersion: 2 })) },
      { name: 'endpoints.json', content: JSON.stringify(baseEndpoints({ roles: { chat: 'src-a/m' } })) },
      { name: 'endpoints.json', content: JSON.stringify(baseEndpoints({ endpoints: [
        { id: 'src-a', protocol: 'openai', baseUrl: 'https://example.test', enable: false },
      ] })) },
      ...[{ manual: 'true' }, { uid: undefined }, { endpointId: 'wrong' }, { modelId: 'wrong' }].map((fields) => ({
        name: 'model-catalog.json' as const,
        content: JSON.stringify({ 'src-a/m': autoEntry('src-a/m', fields) }),
      })),
    ];
    for (const { name, content } of cases) {
      const dataDir = makeDataDir();
      writeJson(dataDir, 'endpoints.json', baseEndpoints());
      writeJson(dataDir, 'model-catalog.json', {});
      fs.writeFileSync(path.join(dataDir, name), content, 'utf8');

      const other = name === 'endpoints.json' ? 'model-catalog.json' : 'endpoints.json';
      const otherBefore = readText(dataDir, other);
      for (const read of [
        () => readEndpointsConfigForView(dataDir),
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
        writeEndpointsConfig(dataDir, baseEndpoints()),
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
      expect(readText(dataDir, other)).toBe(otherBefore);
      expect(fs.readdirSync(dataDir).sort()).toEqual(['endpoints.json', 'model-catalog.json']);
    }
  });
});
