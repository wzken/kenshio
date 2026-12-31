import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  SECRET_KEEP_SENTINEL,
  validateConfigShape,
  validatePluginConfigDraft,
} from '../../web/src/lib/config-validation.ts';
import type { PluginConfigSchema, PluginItem } from '../../web/src/types.ts';
import { name as memorySystemId, schema as memorySystemSchema } from '../../src/plugins/memory-system.ts';
import { name as mediaId, schema as mediaSchema } from '../../src/plugins/media-runtime.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB_SRC = path.join(REPO_ROOT, 'web', 'src');

function readWeb(relPath: string): string {
  return fs.readFileSync(path.join(WEB_SRC, relPath), 'utf8');
}

describe('L3 config center', () => {
  it('separates bots from configuration without aliases for retired routes', () => {
    const navigation = readWeb('navigation.ts');
    const app = readWeb('App.tsx');
    const palette = readWeb('components/CommandPalette.tsx');
    const actionCards = readWeb('lib/action-card.ts');

    expect(navigation).toContain("{ id: 'ai', label: 'AI 与对话' }");
    expect(navigation).toContain("{ id: 'platforms', label: '平台与接入' }");
    expect(navigation).toContain("{ id: 'access', label: '访问与治理' }");
    expect(navigation).toContain("{ id: 'system', label: '系统与存储' }");
    expect(navigation).not.toContain("{ id: 'raw-json'");
    expect(navigation).not.toMatch(/LEGACY_\w+_REDIRECTS|configs:|config\/platforms|config\/raw-json/);
    expect(navigation).not.toContain("{ id: 'sessions', label: '会话规则' }");
    expect(navigation).not.toMatch(/config\/sessions|config\/storage|system\/storage|\brules:/);
    expect(navigation).toContain("'ext-session-rules': { nav: 'config', subTab: 'access' }");

    expect(app).not.toContain("activeRoute.subTab === 'storage'");
    expect(palette).toContain("nav: 'bots', subTab: 'platforms'");
    expect(palette).toContain("nav: 'config', subTab: 'system'");
    expect(palette).not.toContain("subTab: 'sessions'");
    expect(palette).not.toContain("nav: 'system', subTab: 'storage'");
    expect(actionCards).toContain("bots: ['platforms']");
    expect(actionCards).toContain("config: ['ai', 'access', 'system']");
    expect(actionCards).toContain("system: ['general', 'security', 'maintenance']");
    expect(actionCards).not.toContain("'storage']");
  });

  async function renderConfig(subTab: string, plugins: PluginItem[], memoryMode?: 'full' | 'readonly' | 'off') {
    const view = '../../web/src/views/ConfigCenterView.tsx';
    const { ConfigCenterView } = await import(view);
    return renderToStaticMarkup(createElement(ConfigCenterView, {
      subTab, memoryMode, routeOwners: ['memory-system'], plugins, pluginsLoading: false, pluginsError: null,
      modelsData: {}, onReloadPlugins: vi.fn(), onOpenExtByName: vi.fn(), onRestart: vi.fn(), showToast: vi.fn(),
    }));
  }

  it('opens the pipeline form alongside the module list without an overview step', async () => {
    const configCenter = readWeb('views/ConfigCenterView.tsx');

    for (const moduleId of [
      'pipeline',
      'llm-router',
      'embed-builtin',
      'memory-system',
      'governance',
      'approval',
      'session-rules',
      'system-settings',
      'logging',
      'ext-observability',
      'storage-sqlite',
      'webui',
    ]) {
      expect(configCenter.split(`id: '${moduleId}'`).length - 1).toBe(1);
    }
    const html = await renderConfig('ai', [{
      id: 'pipeline', name: 'pipeline', isCore: true, enabled: true, status: 'running',
      schema: { title: '消息流水线', fields: { chatWakePrefix: { type: 'string', label: '唤醒词' } } },
      config: { chatWakePrefix: 'hello' },
    }]);
    expect(html).toContain('aria-label="配置分类"');
    expect(html).toContain('对话与识图路由');
    expect(html).toContain('id="cfg-mod-pipeline"');
    expect(html).toContain('value="hello"');
    expect(html).not.toContain('返回');
    expect(configCenter).not.toMatch(/raw-json|源码配置|renderModuleCard/);
    expect(configCenter).toContain('SystemSettingsModule');
    expect(configCenter).toMatch(/id: 'memory-system',\s+section: 'ai',[\s\S]{0,120}subtitle: '记忆读写、自动学习与整理间隔'/);
    expect(configCenter).toContain('SessionRulesPanel');
    expect(configCenter).not.toContain('adapter-onebot');
    expect(configCenter).not.toContain('adapter-telegram');
  });

  it('searches collapsed advanced fields and marks restart-sensitive fields', () => {
    const schemaForm = readWeb('components/ui/schema-form.tsx');
    const configCenter = readWeb('views/ConfigCenterView.tsx');
    const visualEditors = readWeb('views/ConfigVisualEditors.tsx');

    expect(schemaForm).toContain('field.advanced === true');
    expect(schemaForm).toContain('open={term ? true : undefined}');
    expect(schemaForm).toContain('data-schema-advanced="true"');
    expect(schemaForm).toContain('搜索匹配已展开');
    expect(schemaForm).toContain('field.requiresRestart === true');
    expect(schemaForm).toContain('需重启');
    expect(configCenter).toContain('schemaWithUiAdvanced');
    expect(configCenter).toContain("approval: ['defaultPolicy']");
    expect(configCenter).toContain("webui: ['host', 'port']");
    expect(visualEditors).toContain("label: 'HTTP 代理'");
    expect(visualEditors).not.toMatch(/label: 'HTTP 代理'[\s\S]{0,120}advanced: true/);
    expect(visualEditors).toMatch(/maxAttempts:[\s\S]{0,160}advanced: true/);
  });

  it('keeps the proxy placeholder in both settings editors and provides an explicit clear action', () => {
    const systemView = readWeb('views/SystemView.tsx');
    const visualEditors = readWeb('views/ConfigVisualEditors.tsx');
    const schemaForm = readWeb('components/ui/schema-form.tsx');
    expect(systemView).toContain("value={draft.httpProxy === SECRET_PLACEHOLDER ? '' : draft.httpProxy}");
    expect(systemView).toContain('proxy !== SECRET_PLACEHOLDER');
    expect(systemView).toContain("updateDraft('httpProxy', '')");
    expect(visualEditors).toMatch(/label: 'HTTP 代理',\s+secret: true/);
    expect(visualEditors).toContain("update({ ...value, httpProxy: '' })");
    expect(schemaForm).toContain("val === SECRET_PLACEHOLDER ? ''");
  });

  it('mounts the dedicated robot editor independently of configuration drafts', () => {
    const app = readWeb('App.tsx');
    expect(app).toMatch(/if \(nav === 'bots'\) \{\s*return <BotsView/);
    expect(app).toContain('onReloadPlugins={refreshPluginManager}');
    expect(app).toContain('data-config-dirty="true"');
    expect(app).toContain("window.addEventListener('beforeunload'");
  });

  it('inlines memory settings and only includes extensions with an enabled, visible schema', async () => {
    const memory: PluginItem = {
      id: memorySystemId, name: memorySystemId, isCore: true, enabled: true, status: 'running',
      schema: memorySystemSchema, config: {},
    };
    const html = await renderConfig('memory', [
      memory,
      { ...memory, id: 'ext-persona-learn', name: 'ext-persona-learn', isCore: false },
      { ...memory, id: 'ext-persona-evolve', name: 'ext-persona-evolve', isCore: false, enabled: false },
    ]);
    expect(html).toContain('id="cfg-mod-memory-system"');
    for (const label of ['读写与学习', '仅读取', '仅会话历史', '保存并重启后生效']) expect(html).toContain(label);
    const off = await renderConfig('memory', [{ ...memory, config: { longTermEnabled: false } }]);
    expect(off).not.toContain('蒸馏扫描间隔（毫秒）');
    expect(off).toMatch(/aria-pressed="true"[^>]*><strong[^>]*>仅会话历史/);
    expect(html).toContain('id="cfg-mod-ext-persona-learn"');
    expect(html).not.toContain('cfg-mod-ext-persona-evolve');
    expect(html).not.toContain('配置分类');
  });

  it('distinguishes running mode from a saved change and keeps media independent of learning', async () => {
    const memory: PluginItem = {
      id: memorySystemId, name: memorySystemId, isCore: true, enabled: true, status: 'running',
      schema: memorySystemSchema, config: { distillIntervalMs: 120_000 },
    };
    const media = { ...memory, id: mediaId, name: mediaId, schema: mediaSchema, config: {} };
    const html = await renderConfig('memory', [memory, media], 'readonly');
    expect(html).toContain('当前生效 <strong>仅读取');
    expect(html).toContain('待重启 <strong>读写与学习');
    expect(html).toContain('立即重启');
    expect(html).toContain('data-config-dirty="false"');
    expect(html).toContain('每 2 分钟');
    expect(html).toMatch(/<details id="cfg-mod-media-runtime"[^>]*class="memory-related">/);
    expect(html).not.toContain('学习暂停');
    for (const field of Object.values(mediaSchema.fields)) expect(html).toContain(field.label);

    const synced = await renderConfig('memory', [memory, { ...media, configHidden: true }], 'full');
    expect(synced).not.toMatch(/立即重启|待重启|cfg-mod-media-runtime/);
    const unknown = await renderConfig('memory', [memory]);
    expect(unknown).not.toMatch(/立即重启|待重启/);
    expect(unknown).toContain('状态未知');
    expect(await renderConfig('ai', [memory, media], 'readonly')).not.toMatch(/cfg-mod-media-runtime|待重启|memory-settings/);
  });

  it('keeps structured model editors without the full-file editor', () => {
    const page = readWeb('views/models/ModelsPage.tsx');
    expect(page).not.toMatch(/ModelsConfigDialog|高级 JSON/);
    for (const component of ['ProviderConfigPanel', 'ProviderModelDialog', 'TaskRoutingPanel', 'ModelCatalogPanel']) {
      expect(page).toContain(`<${component}`);
    }
    expect(readWeb('views/models/api.ts')).not.toContain('/api/models/config');
  });

  it('guards independent editors and never replaces an edited source or model silently', () => {
    const page = readWeb('views/models/ModelsPage.tsx');
    expect(page).toContain('data-config-dirty={editor.sourceDirty || editor.savingSource}');
    expect(page).toContain("tab === 'routing' && editor.rolesReady");
    const hook = readWeb('views/models/useModelsEditor.ts');
    for (const action of ['selectSource', 'startNewSource', 'discardDraft']) {
      expect(hook).toMatch(new RegExp(`const ${action} = [^\\n]+\\n[^\\n]+!allowReplace\\(\\)`));
    }
    expect(hook).toContain('preserveDraft: sourceDirty && selectedSourceId !== sourceId');
    for (const panel of ['models/ProviderModelDialog', 'models/TaskRoutingPanel', 'models/EmbeddingEnginePanel',
      'models/ModelCatalogPanel', 'extensions/TtsView', 'SessionRulesPanel', 'SandboxPanel', 'SystemView']) {
      expect(readWeb(`views/${panel}.tsx`), panel).toContain('data-config-dirty=');
    }
    const modelDialog = readWeb('views/models/ProviderModelDialog.tsx');
    expect(modelDialog).toContain('if (!next) requestClose()');
    expect(modelDialog).toContain('onClick={requestClose}');
    expect(modelDialog).toContain('if (ok) onClose()');
    expect(readWeb('views/models/TaskRoutingPanel.tsx')).toMatch(/await modelsApi\.patchTaskRoles\([^)]+\);\s+await onSaved\(saved\);\s+setChanges\(\{\}\)/);
    expect(readWeb('views/models/EmbeddingEnginePanel.tsx')).toMatch(/await modelsApi\.saveRoles\([^)]+\);\s+await onSaved\(saved\);\s+setDirty\(false\)/);
    expect(readWeb('views/SessionRulesPanel.tsx')).toContain('if (next === scopeMode || !allowReplace()) return');
    expect(readWeb('views/SandboxPanel.tsx')).toMatch(/if \(res.activationFailed\) throw[\s\S]*?setDirty\(false\)/);
  });

  it('enforces the memory distillation interval in all Studio drafts', () => {
    const schemas = new Map([[memorySystemId, memorySystemSchema]]);
    const validateDraft = (config: Record<string, unknown>) => [
      validatePluginConfigDraft(memorySystemSchema, config),
      validateConfigShape(`plugin:${memorySystemId}`, config, memorySystemSchema),
      validateConfigShape('plugin-configs.json', { [memorySystemId]: { config } }, undefined, schemas),
    ];
    expect(validateDraft({})).toEqual([null, null, null]);
    for (const distillIntervalMs of [1_000, 12_345, 3_600_000]) {
      expect(validateDraft({ distillIntervalMs })).toEqual([null, null, null]);
    }
    for (const distillIntervalMs of [999, 3_600_001, 12_345.5, '12345', null, Infinity]) {
      for (const error of validateDraft({ distillIntervalMs })) {
        expect(error).toMatch(/distillIntervalMs.*1000.*3600000/);
      }
    }
  });

  it('validates every raw config shape and plugin schema field type before save', () => {
    expect(validateConfigShape('system.json', {})).toBeNull();
    expect(validateConfigShape('system.json', [])).toContain('system.json');
    expect(validateConfigShape('plugin-configs.json', {})).toBeNull();
    expect(validateConfigShape('plugin-configs.json', null)).toContain('plugin-configs.json');

    expect(validateConfigShape('admins.json', [])).toBeNull();
    expect(validateConfigShape('admins.json', [{ platform: 'qq', uid: '10001' }])).toBeNull();
    expect(validateConfigShape('admins.json', [{ platform: 'qq', uid: 10001 }])).toContain('platform');

    const schema: PluginConfigSchema = {
      title: '测试插件',
      fields: {
        text: { type: 'string', label: '文本' },
        area: { type: 'textarea', label: '多行文本' },
        list: { type: 'string[]', label: '文本列表' },
        count: { type: 'number', label: '数量' },
        enabled: { type: 'boolean', label: '启用' },
        choice: { type: 'select', label: '选项', options: ['a', 'b'] },
        model: { type: 'model', label: '模型' },
        persona: { type: 'persona', label: '人格' },
        scopes: { type: 'scope', label: '作用域', multiple: true },
        extra: { type: 'json', label: '扩展 JSON' },
        secret: { type: 'string', label: '密钥', secret: true },
        secretList: { type: 'string[]', label: '密钥列表', secret: true },
      },
    };
    const valid = {
      text: 'value',
      area: 'long value',
      list: ['a', 'b'],
      count: 1,
      enabled: true,
      choice: 'a',
      model: { uid: 'main/model', params: { temperature: 0.2 } },
      persona: 'default',
      scopes: ['qq:group:1'],
      extra: { nested: [1, true, null] },
      secret: SECRET_KEEP_SENTINEL,
      secretList: SECRET_KEEP_SENTINEL,
    };

    expect(validatePluginConfigDraft(schema, valid)).toBeNull();
    expect(validateConfigShape('plugin:demo', valid, schema)).toBeNull();
    expect(validateConfigShape('plugin:demo', [], schema)).toContain('JSON 对象');

    const invalidCases: Array<[keyof typeof valid, unknown]> = [
      ['text', 1],
      ['area', false],
      ['list', 'not-a-list'],
      ['count', '1'],
      ['enabled', 'true'],
      ['choice', 1],
      ['model', { uid: 1 }],
      ['persona', 'x'.repeat(129)],
      ['scopes', 'qq:group:1'],
      ['extra', () => true],
    ];
    for (const [key, value] of invalidCases) {
      expect(validatePluginConfigDraft(schema, { [key]: value })).not.toBeNull();
    }
    expect(validatePluginConfigDraft(schema, { secret: 'new-secret' })).toBeNull();
  });

  it('generation-guards plugin reads/saves and visual system settings reads', () => {
    const pluginsView = readWeb('views/PluginsView.tsx');
    const configCenter = readWeb('views/ConfigCenterView.tsx');

    expect(pluginsView).toContain('const configRequest = React.useRef(0)');
    expect(pluginsView).toContain('const request = ++configRequest.current');
    expect(pluginsView).toContain('await api<');
    expect(pluginsView).toContain("'GET', `/api/configs/${encodeURIComponent(`plugin:${plugin.id}`)}`");
    expect(pluginsView).toContain('setConfigDraft({})');
    expect(pluginsView).toContain("setConfigLoadError(errorCopy('读取插件配置失败'");
    expect(pluginsView).toContain('重试读取');
    expect(pluginsView).toContain('configLoading || Boolean(configLoadError) || configHidden');
    expect(pluginsView).toContain('validatePluginConfigDraft(configSchema, configDraft)');
    expect(pluginsView).toMatch(
      /const request = configRequest\.current;[\s\S]*?await savePluginConfig\('POST',[\s\S]*?if \(request !== configRequest\.current\) return;[\s\S]*?await onReload\(\);[\s\S]*?if \(request !== configRequest\.current\) return;[\s\S]*?setConfigPlugin\(null\);/,
    );
    expect(pluginsView).toContain('if (request === configRequest.current) setSavingConfig(false)');

    expect(configCenter).toContain('const seq = ++loadSeqRef.current');
    expect(configCenter).toContain('if (seq !== loadSeqRef.current) return');
    expect(configCenter).toContain('!configLoading && !configLoadError && dirty && !saving');
    expect(configCenter).toContain('if (configLoading || configLoadError || !dirty) throw');
    expect(configCenter).toContain('disabled={!canSaveConfig}');
    expect(configCenter).toContain('data-config-dirty={anyDirty}');
    expect(configCenter).not.toContain('beforeunload');
    expect(readWeb('App.tsx')).toMatch(/if \(!document\.querySelector\('\[data-config-dirty="true"\]'\)\) return;\s*e\.preventDefault\(\)/);
  });
});
