import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SECRET_KEEP_SENTINEL,
  validateConfigShape,
  validatePluginConfigDraft,
} from '../../web/src/lib/config-validation.ts';
import { validateModelsConfigDraft } from '../../web/src/views/models/config-validation.ts';
import type { PluginConfigSchema } from '../../web/src/types.ts';
import { name as memorySystemId, schema as memorySystemSchema } from '../../src/plugins/memory-system.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB_SRC = path.join(REPO_ROOT, 'web', 'src');

function readWeb(relPath: string): string {
  return fs.readFileSync(path.join(WEB_SRC, relPath), 'utf8');
}

describe('L3 config center', () => {
  it('uses five clear sections and redirects retired config routes', () => {
    const navigation = readWeb('navigation.ts');
    const app = readWeb('App.tsx');
    const palette = readWeb('components/CommandPalette.tsx');
    const actionCards = readWeb('components/ActionCardBlock.tsx');

    expect(navigation).toContain("{ id: 'ai', label: 'AI 与对话' }");
    expect(navigation).toContain("{ id: 'platforms', label: '平台与接入' }");
    expect(navigation).toContain("{ id: 'access', label: '访问与治理' }");
    expect(navigation).toContain("{ id: 'system', label: '系统与存储' }");
    expect(navigation).toContain("{ id: 'raw-json', label: '源码配置' }");
    expect(navigation).not.toContain("{ id: 'sessions', label: '会话规则' }");
    expect(navigation).toContain("'config/sessions': { nav: 'config', subTab: 'access' }");
    expect(navigation).toContain("'config/storage': { nav: 'config', subTab: 'system' }");
    expect(navigation).toContain("'system/storage': { nav: 'config', subTab: 'system' }");
    expect(navigation).toContain("rules: { nav: 'config', subTab: 'access' }");
    expect(navigation).not.toContain("rules: { nav: 'config', subTab: 'platforms' }");
    expect(navigation).toContain("'ext-session-rules': { nav: 'config', subTab: 'access' }");

    expect(app).not.toContain("activeRoute.subTab === 'storage'");
    expect(palette).not.toContain("subTab: 'sessions'");
    expect(palette).not.toContain("nav: 'system', subTab: 'storage'");
    expect(actionCards).toContain("config: ['ai', 'platforms', 'access', 'system', 'raw-json']");
    expect(actionCards).toContain("system: ['general', 'security', 'maintenance']");
    expect(actionCards).not.toContain("'storage']");
  });

  it('keeps the first screen to section cards and opens one module at a time', () => {
    const configCenter = readWeb('views/ConfigCenterView.tsx');

    for (const moduleId of [
      'pipeline',
      'llm-router',
      'embed-builtin',
      'memory-system',
      'adapter-onebot',
      'adapter-telegram',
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
    expect(configCenter).toContain('const [activeModuleId, setActiveModuleId]');
    expect(configCenter).toContain('setActiveModuleId(null)');
    expect(configCenter).toContain('visibleModules.map(renderModuleCard)');
    expect(configCenter).toContain('detailModules.map((mod) => renderModuleSection(mod))');
    expect(configCenter).toContain('SystemSettingsModule');
    expect(configCenter).toMatch(/id: 'memory-system',\s+section: 'ai',[\s\S]{0,120}subtitle: '蒸馏扫描间隔'/);
    expect(configCenter).toContain('SessionRulesPanel');
    expect(configCenter).toContain('保存后自动应用');
    expect(configCenter).toContain('自动重连');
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

  it('proves the plugin visual editor is synchronous and the parent owns all async guards', () => {
    const editor = readWeb('views/config-visual/PluginConfigsEditor.tsx');
    const configs = readWeb('views/ConfigsAndLogsView.tsx');

    // PluginConfigsEditor receives the complete file snapshot and emits controlled updates.
    // It has no per-plugin fetch, save mutation, or internal selected-plugin request state,
    // so a rapid plugin switch cannot leave a late response queued inside this component.
    expect(editor).not.toContain('/api/');
    expect(editor).not.toContain('async ');
    expect(editor).not.toContain('configLoading');
    expect(editor).toContain('data: Record<string, unknown>');
    expect(editor).toContain('onChange: (next: Record<string, unknown>) => void');

    // The async file loader that hosts this editor is generation-guarded, and save is
    // impossible while that generation is loading, failed, or not valid JSON.
    expect(configs).toContain('const contentSeqRef = React.useRef(0)');
    expect(configs).toContain('const seq = ++contentSeqRef.current');
    expect(configs).toContain('if (seq !== contentSeqRef.current) return');
    expect(configs).toContain('const [configLoadError, setConfigLoadError]');
    expect(configs).toContain('const canSaveConfig = Boolean(');
    expect(configs).toContain('!contentLoading');
    expect(configs).toContain('!configLoadError');
    expect(configs).toContain('jsonValidation.valid');
    expect(configs).toContain('disabled={!canSaveConfig}');
    expect(configs).toContain('if (!canSaveConfig) return');
    expect(configs).toContain('if (saving) return');
    expect(configs).toContain('重试读取');
  });

  it('validates the model JSON draft before save', () => {
    expect(validateModelsConfigDraft({
      endpoints: [{ id: 'main' }],
      roles: { chat: { primary: 'main/model' } },
      embedProfiles: {},
      overrides: { 'main/model': { temperature: 0.2 } },
      ignoredUids: ['main/old-model'],
    })).toBeNull();
    expect(validateModelsConfigDraft({ endpoints: [null] })).toContain('endpoints');
    expect(validateModelsConfigDraft({ endpoints: [], roles: [] })).toContain('roles');
    expect(validateModelsConfigDraft({ endpoints: [], overrides: { x: 1 } })).toContain('overrides');
    expect(validateModelsConfigDraft({ endpoints: [], ignoredUids: [''] })).toContain('ignoredUids');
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

  it('generation-guards plugin reads/saves and raw JSON saves', () => {
    const pluginsView = readWeb('views/PluginsView.tsx');
    const configs = readWeb('views/ConfigsAndLogsView.tsx');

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

    expect(configs).toContain('validateConfigShape');
    expect(configs).toContain('const configValidationError = React.useMemo');
    expect(configs).toContain('&& !configValidationError');
    expect(configs).toContain('const saveSeqRef = React.useRef(0)');
    expect(configs).toContain("const editorTextRef = React.useRef('')");
    expect(configs).toContain('const request = ++saveSeqRef.current');
    expect(configs).toContain('contentSeqRef.current === contentSeq');
    expect(configs).toContain('editorTextRef.current === expectedText');
    expect(configs).toContain('if (!isCurrent(submittedText)) return');
    expect(configs).toContain('if (!isCurrent(nextText)) return');
    expect(configs).toContain('if (request === saveSeqRef.current) setSaving(false)');

    const saveStart = configs.indexOf('const saveConfig = async () => {');
    const saveEnd = configs.indexOf('const handleVisualChange', saveStart);
    const saveBlock = configs.slice(saveStart, saveEnd);
    expect(saveBlock.indexOf('if (configValidationError)')).toBeLessThan(
      saveBlock.indexOf('await savePluginConfig<PluginConfigResponse>'),
    );
    expect(saveBlock.indexOf('if (!isCurrent(submittedText)) return')).toBeLessThan(
      saveBlock.indexOf('setEditorText(nextText)'),
    );
    expect(saveBlock.indexOf('if (!isCurrent(nextText)) return')).toBeLessThan(
      saveBlock.indexOf('showToast(`「${pluginItem.label}」${effect}`'),
    );
  });
});
