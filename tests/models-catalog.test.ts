import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as lifecyclePlugin from '../src/plugins/lifecycle.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import * as webuiPlugin from '../src/plugins/webui/index.ts';
import * as pluginManagerPlugin from '../src/plugins/webui/plugin-manager.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router/index.ts';

/**
 * 细粒度模型 API 的真实 WebUI 上下文测试（鉴权 + 同源 + 落盘）。
 *
 * 覆盖手动模型增删、provider 覆写、忽略清单、旧整表接口下线与损坏 payload 保护。
 */
vi.setConfig({ testTimeout: 60_000 });

const AUTO_ENTRY = {
  uid: 'openai/gpt-4o',
  endpointId: 'openai',
  modelId: 'gpt-4o',
  contextWindow: 128000,
  maxOutputTokens: 16384,
  supportedParameters: ['tools', 'response_format'],
  reasoningLevels: ['low', 'high'],
  modalities: ['text', 'image'],
  capabilities: { vision: true, tools: true, jsonMode: true, reasoning: false, embedding: false, decision: false },
  quirks: {},
  discoveredAt: '2026-01-01T00:00:00.000Z',
};

describe('webui fine-grained models API', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupWebui(password = 'pw-123456') {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-models-catalog-'));
    cleanups.push(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    const dataDir = path.join(tempRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'plugins', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(tempRoot, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tempRoot, 'public', 'index.html'), '<html><body>Kenshio UI</body></html>', 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'endpoints.json'),
      JSON.stringify({
        schemaVersion: 3, embedProfiles: {}, overrides: {}, ignoredUids: [],
        endpoints: [{ id: 'openai', protocol: 'openai', baseUrl: 'https://api.example.com/v1' }],
        roles: {},
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, 'model-catalog.json'),
      JSON.stringify({ [AUTO_ENTRY.uid]: AUTO_ENTRY }),
      'utf8',
    );

    const ctx = new Context();
    await ctx.plugin(lifecyclePlugin, { dataDir, safeMode: false, registerSignalHandlers: false });
    await ctx.plugin(pipelinePlugin, {});

    let port = 0;
    cleanups.push(() => ctx.root.fiber.dispose());
    await ctx.plugin(pluginManagerPlugin, { rootDir: tempRoot, dataDir });
    await ctx.plugin(webuiPlugin, {
      rootDir: tempRoot,
      dataDir,
      host: '127.0.0.1',
      port: 0,
      password,
      reservedApiRoutes: llmRouterPlugin.studioRoutes.map((route) => ({ ...route, owner: llmRouterPlugin })),
      onListening: (p) => {
        port = p;
      },
    });
    await ctx.plugin(llmRouterPlugin, { dataDir });
    const reload = vi.spyOn(ctx.llm as llmRouterPlugin.LlmRouterService, 'reloadConfig');
    return { dataDir, baseUrl: `http://127.0.0.1:${port}`, reloadCalls: () => reload.mock.calls.length };
  }

  async function loginAsAdmin(baseUrl: string, password: string): Promise<Record<string, string>> {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    return { Authorization: `Bearer ${token}` };
  }

  function readJson(dataDir: string, name: string): Record<string, any> {
    return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')) as Record<string, any>;
  }

  function tmpFiles(dataDir: string): string[] {
    return fs.readdirSync(dataDir).filter((name) => name.includes('.tmp'));
  }

  function jsonHeaders(headers: Record<string, string>): Record<string, string> {
    return { ...headers, 'Content-Type': 'application/json' };
  }

  it('adds a manual model atomically, preserves auto entries, and reloads the LLM config', async () => {
    const { dataDir, baseUrl, reloadCalls } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    const before = reloadCalls();

    const res = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers: jsonHeaders(auth),
      body: JSON.stringify({
        sourceId: 'openai',
        modelId: 'my-custom-vl',
        entry: {
          capabilities: { vision: true, tools: true, embedding: false },
          defaultParams: { reasoningEffort: 'high' },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; provider: Record<string, any> };
    expect(body.ok).toBe(true);
    expect(body.provider.uid).toBe('openai/my-custom-vl');
    expect(body.provider.manual).toBe(true);
    expect(body.provider.capabilities).toEqual({
      vision: true,
      tools: true,
      jsonMode: false,
      reasoning: false,
      embedding: false,
      decision: false,
    });
    expect(body.provider.defaultParams).toEqual({ reasoningEffort: 'high' });
    expect(reloadCalls()).toBeGreaterThan(before);

    const onDisk = readJson(dataDir, 'model-catalog.json');
    expect(Object.keys(onDisk).sort()).toEqual(['openai/gpt-4o', 'openai/my-custom-vl']);
    expect(onDisk['openai/gpt-4o']).toEqual(AUTO_ENTRY);
    expect(onDisk['openai/my-custom-vl'].manual).toBe(true);
    expect(tmpFiles(dataDir)).toEqual([]);

    const models = await fetch(`${baseUrl}/api/models`, { headers: auth });
    expect(models.status).toBe(200);
    const view = (await models.json()) as { catalog: Record<string, any>; overrides: Record<string, unknown> };
    expect(view.catalog['openai/my-custom-vl'].manual).toBe(true);
    expect(view.overrides).toEqual({});
  });

  it('replaces a provider override and removes it with null', async () => {
    const { dataDir, baseUrl, reloadCalls } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    const before = reloadCalls();

    const put = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(AUTO_ENTRY.uid)}/override`, {
      method: 'PUT',
      headers: jsonHeaders(auth),
      body: JSON.stringify({
        override: {
          enabled: false,
          capabilities: { vision: false, reasoning: true },
          quirks: { dropTopP: true },
          defaultParams: { temperature: 0.25 },
        },
      }),
    });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { provider: Record<string, any> };
    expect(putBody.provider.enabled).toBe(false);
    expect(putBody.provider).not.toHaveProperty('enable');
    expect(putBody.provider.effectiveCapabilities.reasoning).toBe(true);
    expect(putBody.provider.quirks).toEqual({ dropTopP: true });
    expect(reloadCalls()).toBeGreaterThan(before);

    const endpoints = readJson(dataDir, 'endpoints.json');
    expect(endpoints.overrides[AUTO_ENTRY.uid]).toEqual({
      enabled: false,
      capabilities: { vision: false, reasoning: true },
      quirks: { dropTopP: true },
      defaultParams: { temperature: 0.25 },
    });

    const clear = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(AUTO_ENTRY.uid)}/override`, {
      method: 'PUT',
      headers: jsonHeaders(auth),
      body: JSON.stringify({ override: null }),
    });
    expect(clear.status).toBe(200);
    expect(readJson(dataDir, 'endpoints.json').overrides[AUTO_ENTRY.uid]).toBeUndefined();
  });

  it('returns upstream metadata as contextLength in provider and source model views', async () => {
    const { baseUrl } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');

    const providersRes = await fetch(`${baseUrl}/api/models/providers?source=openai`, {
      headers: auth,
    });
    expect(providersRes.status).toBe(200);
    const providersBody = (await providersRes.json()) as {
      providers: Array<Record<string, unknown>>;
      modelMetadata: Record<string, Record<string, unknown>>;
    };
    expect(providersBody.providers[0]).toMatchObject({
      uid: AUTO_ENTRY.uid,
      contextLength: 128000,
      maxOutputTokens: 16384,
      supportedParameters: ['tools', 'response_format'],
      reasoningLevels: ['low', 'high'],
      modalities: ['text', 'image'],
      capabilities: expect.objectContaining({ vision: true, tools: true }),
    });
    expect(providersBody.providers[0]).not.toHaveProperty('contextWindow');
    expect(providersBody.modelMetadata[AUTO_ENTRY.uid]).toMatchObject({
      contextLength: 128000,
      maxOutputTokens: 16384,
      capabilities: expect.objectContaining({ vision: true, tools: true }),
    });

    const modelsRes = await fetch(`${baseUrl}/api/models/sources/openai/models`, {
      headers: auth,
    });
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as {
      models: Array<Record<string, unknown>>;
    };
    expect(modelsBody.models[0]).toMatchObject({
      uid: AUTO_ENTRY.uid,
      contextLength: 128000,
      maxOutputTokens: 16384,
      supportedParameters: ['tools', 'response_format'],
      reasoningLevels: ['low', 'high'],
      modalities: ['text', 'image'],
    });
    expect(modelsBody.models[0]).not.toHaveProperty('contextWindow');
  });

  it('persists upstream metadata supplied when adding a manual model', async () => {
    const { dataDir, baseUrl } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    const res = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers: jsonHeaders(auth),
      body: JSON.stringify({
        sourceId: 'openai',
        modelId: 'manual-with-metadata',
        entry: {
          contextWindow: 64000,
          maxOutputTokens: 4096,
          supportedParameters: ['tools'],
          reasoningLevels: ['low'],
          modalities: ['text'],
          capabilities: { tools: true },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { provider: Record<string, unknown> };
    expect(body.provider).toMatchObject({
      contextLength: 64000,
      maxOutputTokens: 4096,
      supportedParameters: ['tools'],
      reasoningLevels: ['low'],
      modalities: ['text'],
      manual: true,
    });
    expect(readJson(dataDir, 'model-catalog.json')['openai/manual-with-metadata']).toMatchObject({
      contextWindow: 64000,
      maxOutputTokens: 4096,
      supportedParameters: ['tools'],
      reasoningLevels: ['low'],
      modalities: ['text'],
    });
  });

  it('deletes manual models and moves auto models into endpoints.json.ignoredUids', async () => {
    const { dataDir, baseUrl } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');

    const added = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers: jsonHeaders(auth),
      body: JSON.stringify({ sourceId: 'openai', modelId: 'manual-a', entry: { capabilities: { tools: true } } }),
    });
    expect(added.status).toBe(200);

    const removedManual = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent('openai/manual-a')}`, {
      method: 'DELETE',
      headers: auth,
    });
    expect(removedManual.status).toBe(200);
    const manualBody = (await removedManual.json()) as { ignored: boolean; removed: Record<string, number> };
    expect(manualBody.ignored).toBe(false);
    expect(manualBody.removed).toEqual({ catalog: 1, overrides: 0 });
    expect(readJson(dataDir, 'model-catalog.json')['openai/manual-a']).toBeUndefined();

    const removedAuto = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(AUTO_ENTRY.uid)}`, {
      method: 'DELETE',
      headers: auth,
    });
    expect(removedAuto.status).toBe(200);
    const autoBody = (await removedAuto.json()) as { ignored: boolean };
    expect(autoBody.ignored).toBe(true);
    expect(readJson(dataDir, 'model-catalog.json')[AUTO_ENTRY.uid]).toBeUndefined();
    expect(readJson(dataDir, 'endpoints.json').ignoredUids).toEqual([AUTO_ENTRY.uid]);

    const ignored = await fetch(`${baseUrl}/api/models/ignored`, { headers: auth });
    expect(ignored.status).toBe(200);
    expect(((await ignored.json()) as { uids: string[] }).uids).toEqual([AUTO_ENTRY.uid]);

    const restore = await fetch(`${baseUrl}/api/models/ignored/${encodeURIComponent(AUTO_ENTRY.uid)}`, {
      method: 'DELETE',
      headers: auth,
    });
    expect(restore.status).toBe(200);
    expect(readJson(dataDir, 'endpoints.json').ignoredUids).toEqual([]);

    expect(
      (
        await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent('openai/missing')}`, {
          method: 'DELETE',
          headers: auth,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent('not-a-uid')}`, {
          method: 'DELETE',
          headers: auth,
        })
      ).status,
    ).toBe(400);
  });

  it('rejects invalid payloads with 400 and leaves the store untouched', async () => {
    const { dataDir, baseUrl } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    const baselineEndpoints = fs.readFileSync(path.join(dataDir, 'endpoints.json'), 'utf8');
    const baselineCatalog = fs.readFileSync(path.join(dataDir, 'model-catalog.json'), 'utf8');
    expect((await fetch(`${baseUrl}/api/models`, { headers: auth })).status).toBe(200);
    for (const body of [{ enable: false }, { enabled: true, enable: false }]) {
      const res = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(AUTO_ENTRY.uid)}/enabled`, {
        method: 'PATCH', headers: jsonHeaders(auth), body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }

    const invalidAdds: Array<{ body: unknown; why: string }> = [
      { body: 'not-an-object', why: 'body 不是对象' },
      { body: { uid: 'openai/m', entry: {} }, why: '不能只提供 uid' },
      { body: { sourceId: '', modelId: 'm', entry: {} }, why: 'uid 端点为空' },
      { body: { sourceId: 'openai', modelId: '', entry: {} }, why: 'uid 模型为空' },
      { body: { sourceId: 'openai', modelId: 'm', entry: 'nope' }, why: 'entry 不是对象' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { endpointId: 'other', modelId: 'm' } }, why: 'endpointId 与 uid 不一致' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { modelId: 'other' } }, why: 'modelId 与 uid 不一致' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { capabilities: { vision: 'yes' } } }, why: '能力不是布尔值' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { capabilities: { unknownCap: true } } }, why: '未知能力键' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { quirks: { dropTemperature: 'yes' } } }, why: '兼容参数不是布尔值' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { defaultParams: { reasoningEffort: '   ' } } }, why: '思考程度非法' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { defaultParams: { temperature: 9 } } }, why: '温度越界' },
      { body: { sourceId: 'openai', modelId: 'm', entry: { secretField: 1 } }, why: '未知条目字段' },
      { body: { sourceId: 'ghost-endpoint', modelId: 'm', entry: {} }, why: '端点不存在' },
    ];
    for (const { body, why } of invalidAdds) {
      const res = await fetch(`${baseUrl}/api/models/providers`, {
        method: 'POST',
        headers: jsonHeaders(auth),
        body: JSON.stringify(body),
      });
      expect(res.status, `expected 400 for ${why}`).toBe(400);
    }

    const invalidOverrides: Array<{ body: unknown; why: string }> = [
      { body: {}, why: '缺少 override 字段' },
      { body: { override: 'nope' }, why: 'override 不是对象' },
      { body: { override: { enabled: 'yes' } }, why: 'enabled 非布尔' },
      { body: { override: { capabilities: { vision: 'yes' } } }, why: '能力非布尔' },
      { body: { override: { unknown: true } }, why: '未知覆盖字段' },
    ];
    for (const { body, why } of invalidOverrides) {
      const res = await fetch(`${baseUrl}/api/models/providers/${encodeURIComponent(AUTO_ENTRY.uid)}/override`, {
        method: 'PUT',
        headers: jsonHeaders(auth),
        body: JSON.stringify(body),
      });
      expect(res.status, `expected 400 for ${why}`).toBe(400);
    }

    expect(fs.readFileSync(path.join(dataDir, 'endpoints.json'), 'utf8')).toBe(baselineEndpoints);
    expect(fs.readFileSync(path.join(dataDir, 'model-catalog.json'), 'utf8')).toBe(baselineCatalog);
    expect(tmpFiles(dataDir)).toEqual([]);
  });

  it('removes the legacy whole-table write endpoints', async () => {
    const { baseUrl } = await setupWebui();
    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    for (const pathName of ['/api/models/catalog', '/api/models/endpoints', '/api/models/overrides']) {
      const res = await fetch(`${baseUrl}${pathName}`, {
        method: 'PUT',
        headers: jsonHeaders(auth),
        body: JSON.stringify({}),
      });
      expect(res.status, pathName).toBe(404);
    }
    for (const pathName of ['/api/configs/model-overrides.json']) {
      const res = await fetch(`${baseUrl}${pathName}`, { headers: auth });
      expect(res.status, pathName).toBe(404);
    }
  });

  it('requires authentication and JSON content type', async () => {
    const { baseUrl } = await setupWebui();
    expect(
      (
        await fetch(`${baseUrl}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceId: 'openai', modelId: 'm', entry: {} }),
        })
      ).status,
    ).toBe(401);

    const auth = await loginAsAdmin(baseUrl, 'pw-123456');
    const res = await fetch(`${baseUrl}/api/models/providers`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ sourceId: 'openai', modelId: 'm', entry: {} }),
    });
    expect(res.status).toBe(415);
  });
});
