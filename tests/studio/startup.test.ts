import { createElement } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

const { paletteLoaded, session } = vi.hoisted(() => ({
  paletteLoaded: vi.fn(),
  session: { authChecked: true, authenticated: false, authDisabled: false, loginPassword: '', loginTotp: '' },
}));
vi.mock('../../web/src/lib/use-auth-session.ts', () => ({ useAuthSession: () => session }));
vi.mock('../../web/src/components/CommandPalette.tsx', async original => {
  paletteLoaded();
  return original<Record<string, unknown>>();
});

it('renders login and the default workspace without evaluating the command panel module', async () => {
  const entry = '../../web/src/App.tsx';
  const { default: App } = await import(entry);
  expect(renderToStaticMarkup(createElement(App))).toContain('登录栞汐控制台');
  expect(paletteLoaded).not.toHaveBeenCalled();
  session.authenticated = true;
  const dashboard = await renderToReadableStream(createElement(App));
  await dashboard.allReady;
  const html = await new Response(dashboard).text();
  expect(html).toContain('搜索功能和配置');
  expect(html).toContain('data-view="overview"');
  expect(paletteLoaded).not.toHaveBeenCalled();

  // Verify the spy is connected to the actual lazy module, not a different path.
  const panel = '../../web/src/components/CommandPalette.tsx';
  const { CommandPalette } = await import(panel);
  expect(paletteLoaded).toHaveBeenCalledOnce();
  const markup = renderToStaticMarkup(createElement(CommandPalette, {
    theme: 'light', pages: [], pendingApprovals: 0, isWorkspaceRouteAvailable: () => true,
    onOpenChange: vi.fn(), onNavigate: vi.fn(), onOpenExt: vi.fn(), onToggleTheme: vi.fn(), onRestart: vi.fn(),
  }));
  expect(markup).toContain('全局命令面板');
  expect(markup).toContain('控制台总览');
});
