import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cognitiveTabs, isStandaloneExtensionPage, memoryToolEnabled, MEMORY_TOOLS, partitionSidebarExtensions, PRIMARY_NAV_ITEMS, resolveRoute } from '../../web/src/navigation.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB_SRC = path.join(REPO_ROOT, 'web', 'src');

function read(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('P4.5 frontend slimming', () => {
  it('shares the standalone page policy across extension entry points', () => {
    const pages = [
      { pluginName: 'media-studio', title: 'Media', group: 'cognitive', url: '' },
      { pluginName: 'ext-webchat', title: 'Chat', url: '' },
      { pluginName: 'ext-notebook', title: 'Notebook', url: '' },
    ];
    expect(pages.filter(isStandaloneExtensionPage)).toEqual([pages[2]]);
    expect(partitionSidebarExtensions(pages, ['media-studio', 'ext-notebook'])).toEqual({ pinned: [pages[2]], collapsible: [] });
    for (const file of ['views/OverviewView.tsx', 'views/PluginsView.tsx', 'components/CommandPalette.tsx']) {
      expect(read(`web/src/${file}`)).toContain('.filter(isStandaloneExtensionPage)');
    }
  });

  it('shows cognition and media tabs only for their authenticated route owners', () => {
    const tabs = (...owners: string[]) => cognitiveTabs(owners).map(({ id }) => id);
    expect(PRIMARY_NAV_ITEMS).toContainEqual(expect.objectContaining({ id: 'cognitive', label: '记忆与媒体' }));
    expect(tabs()).toEqual([]);
    expect(tabs('memory-ledger', 'memory-recent', 'memory-distill', 'memory-recall')).toEqual([]);
    expect(tabs('conversation-core')).toEqual(['space', 'personas', 'wm']);
    expect(tabs('memory-system')).toEqual(['memory']);
    expect(tabs('turn-runtime', 'media-studio')).toEqual(['media', 'flow']);
    expect(tabs('conversation-core', 'memory-system', 'turn-runtime', 'media-studio')).toEqual(['space', 'media', 'personas', 'wm', 'flow', 'memory']);
    expect(resolveRoute('cognitive')).toEqual({ nav: 'cognitive', subTab: 'space' });
    expect(resolveRoute('cognitive', 'personas')).toEqual({ nav: 'cognitive', subTab: 'personas' });
    for (const name of ['memory-ledger', 'memory-recent', 'memory-distill', 'memory-recall']) {
      expect(resolveRoute(`ext:${name}`).nav).toBe('extensions');
    }
  });

  it('routes platform setup and saved history directly and retires the raw configuration editor', () => {
    for (const path of ['configs', 'approvals', 'rules', 'platforms', 'conversation', 'plugins', 'media', 'logs',
      'config/platforms', 'config/raw-json', 'config/sessions', 'config/storage', 'system/storage', 'data/conversations',
      'extensions/mcp-skills', 'config/', 'unknown/approvals', 'ext:', 'ext:ext-subagent/wm', 'ext:a?b', 'constructor']) {
      const [nav, tab] = path.split('/');
      expect(resolveRoute(nav!, tab), path).toEqual({ nav: 'overview', subTab: 'dashboard' });
    }
    expect(resolveRoute('config')).toEqual({ nav: 'config', subTab: 'ai' });
    expect(resolveRoute('bots', 'platforms')).toEqual({nav: 'bots', subTab: 'platforms'});
    expect(resolveRoute('observability', 'conversations')).toEqual({nav: 'observability', subTab: 'conversations'});
    expect(resolveRoute('ext:ext-subagent')).toEqual({ nav: 'extensions', subTab: 'installed', extPlugin: 'ext-subagent' });
    expect(resolveRoute('ext:ext-mcp-skills')).toEqual({ nav: 'extensions', subTab: 'mcp' });
    expect(resolveRoute('extensions', 'skills')).toEqual({ nav: 'extensions', subTab: 'skills' });
    expect(resolveRoute('cognitive', 'space')).toEqual({nav: 'cognitive', subTab: 'space'});
    expect(resolveRoute('models', 'routing')).toEqual({nav: 'models', subTab: 'routing'});
    expect(read('web/src/components/CommandPalette.tsx')).not.toMatch(/raw-json|源码配置/);
  });

  it('removes echarts from manifests and renders working-memory charts with SVG', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string> };
    const lock = read('package-lock.json');
    const lens = read('web/src/views/cognitive/WorkingMemoryLens.tsx');

    expect(pkg.dependencies?.echarts).toBeUndefined();
    expect(lock).not.toContain('node_modules/echarts');
    expect(lock).not.toContain('node_modules/zrender');
    expect(lens).not.toContain("from 'echarts'");
    expect(lens).not.toContain('echarts.init');
    expect(lens).toContain('<svg');
    expect(lens).toContain('viewBox');
    expect(lens).toContain('data-testid="wm-trend-chart"');
    expect(lens).toContain('data-testid="wm-gauge"');
    expect(lens).toContain('四段工作记忆与前缀缓存命中趋势');
  });

  it('accepts exactly the registered memory pages and limits tools to mounted capabilities', () => {
    for (const tool of MEMORY_TOOLS) {
      expect(resolveRoute('cognitive', `space/${tool}`)).toEqual({ nav: 'cognitive', subTab: 'space', memoryTool: tool });
      expect(memoryToolEnabled(tool, false, false)).toBe(tool === 'list' || tool === 'graph');
      expect(memoryToolEnabled(tool, true, false)).toBe(tool !== 'proactive');
    }
    for (const tab of ['space/unknown', 'space/graph/edit', 'space/', 'space/constructor', 'space/list?scope=qq']) {
      expect(resolveRoute('cognitive', tab).nav).toBe('overview');
    }
  });

  it('keeps the protected graph and flow engines behind separate asynchronous boundaries', () => {
    const cognitive = read('web/src/views/CognitiveView.tsx');
    const spaceLens = read('web/src/views/cognitive/SpaceLens.tsx');
    const graph = read('web/src/views/cognitive/MemoryGraph.tsx');
    const timeline = read('web/src/views/cognitive/MemoryGraphTimeline.tsx');
    const layout = read('web/src/views/cognitive/use-star-layout.ts');
    const drawer = read('web/src/views/cognitive/MemoryGraphDrawer.tsx');
    const painter = read('web/src/views/cognitive/star-painter.ts');
    const model = read('web/src/views/cognitive/star-model.ts');
    const flowLens = read('web/src/views/cognitive/FlowLens.tsx');

    expect(spaceLens).not.toMatch(/from ['"](?:react-force-graph-2d|\.\/MemoryGraph)['"]/);
    expect(spaceLens).toContain("React.lazy(() => import('./MemoryGraph')");
    expect(cognitive).toContain("React.lazy(() => import('./cognitive/FlowLens')");
    expect(cognitive).toContain("React.lazy(() => import('./cognitive/WorkingMemoryLens')");
    expect(graph).toContain("from 'react-force-graph-2d'");
    expect((graph + drawer + painter + model + timeline + layout).length).toBeGreaterThan(60_000);
    expect(graph).toMatch(/<ForceGraph2D[\s\S]*?nodeCanvasObject=\{paintNode\}/);
    expect(graph).toContain('<MemoryGraphTimeline');
    expect(timeline).toContain('记忆生长时间轴');
    expect(layout).toContain('posCacheRef.current.set');
    expect(drawer).toMatch(/证据溯源与版本演进[\s\S]*?handleRollback/);
    expect(painter).toMatch(/drawStarSpikes[\s\S]*?drawOrbitalRing[\s\S]*?ctx.drawImage/);
    expect(flowLens).toContain("from '@xyflow/react'");
    expect(flowLens.length).toBeGreaterThan(20_000);
  });

  it('keeps ConfigVisualEditors lean and delegates shared fields to SchemaForm', () => {
    const source = fs.readFileSync(path.join(WEB_SRC, 'views', 'ConfigVisualEditors.tsx'), 'utf8');
    const lineCount = source.split('\n').length;
    expect(lineCount).toBeLessThan(700);
    expect(source).toMatch(/<SchemaForm\s+schema=\{SYSTEM_SCHEMA\}/);
    expect(source).not.toContain('endpoints.json');
    expect(source).not.toContain('config-visual/');
    expect(source).not.toContain('JSON 源码');
    expect(read('web/src/views/SystemView.tsx')).toContain('/api/admins');
    expect(source).not.toMatch(/\bTODO\b|NotImplemented|it\.skip|it\.todo/);
  });

  it('delegates App session, log, approval, and extension SSE effects to focused hooks', () => {
    const app = read('web/src/App.tsx');

    expect(app).toContain("from './lib/use-auth-session'");
    expect(app).toContain("from './lib/use-log-stream'");
    expect(app).toContain("from './lib/use-approvals-polling'");
    expect(app).toContain("from './lib/use-ext-bridge-sse'");
    expect(app).not.toContain("fetch('/api/logs/stream'");
    expect(app).not.toContain("fetch('/api/auth/login'");
    expect(app).not.toContain('sseAbortMapRef');

    expect(app).toContain("msg.type === 'download'");
    expect(app).toContain("'X-Kenshio-Ext-Plugin'");
    expect(app).toContain('extBridgeNonceRef');
    expect(app).toContain('msg.nonce !== extBridgeNonceRef.current');
    expect(app).toContain('data.bridgeNonce');
  });
});
