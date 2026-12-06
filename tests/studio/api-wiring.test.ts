import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasInvalidPathEncoding, matchPath } from '../../src/studio/routes.ts';
import {
  checkApiWiring,
  REPO_ROOT,
} from '../../scripts/check-api-wiring.mjs';

it('decodes route identifiers while preserving path segment boundaries', () => {
  const route = '/api/resource/:id';
  for (const id of ['例子', 'group:42', 'name with space']) {
    const url = `/api/resource/${encodeURIComponent(id)}`;
    expect(hasInvalidPathEncoding(url)).toBe(false);
    expect(matchPath(route, url)).toEqual({ id });
  }
  expect(matchPath(route, '/api/resources/42')).toBeUndefined();
});

describe('STUDIO-06 API 接线门禁', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function fixture(routes: Array<{ method: string; path: string }>, webCalls: string[]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m5-wiring-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'src', 'studio'), { recursive: true });
    fs.mkdirSync(path.join(root, 'web', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src', 'studio', 'routes.ts'),
      routes.map((route) => `const x = { method: '${route.method}', path: '${route.path}' };`).join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'web', 'src', 'calls.ts'),
      webCalls.map((call) => `fetch('${call}');`).join('\n'),
      'utf8',
    );
    return root;
  }

  it('STUDIO-06: 允许自由扩展已接线路由，仍拦截重复路由', () => {
    const routes = [
      ...Array.from({ length: 25 }, (_, index) => ({ method: 'GET', path: `/api/cognitive/r${index}` })),
      ...Array.from({ length: 15 }, (_, index) => ({ method: 'PATCH', path: `/api/media/r${index}` })),
    ];
    const root = fixture(routes, routes.map((route) => route.path));
    const result = checkApiWiring(root);
    expect(result.ok).toBe(true);
    expect(result.cognitive.length).toBe(25);
    expect(result.media.length).toBe(15);
    expect(result.missing).toEqual([]);

    const dupRoot = fixture(
      [
        { method: 'GET', path: '/api/cognitive/dup' },
        { method: 'GET', path: '/api/cognitive/dup' },
      ],
      ['/api/cognitive/dup'],
    );
    const dupResult = checkApiWiring(dupRoot);
    expect(dupResult.ok).toBe(false);
    expect(dupResult.errors.join(' ')).toContain('重复路由');
  });

  it('STUDIO-06: 揪出未被 web/src 调用的僵尸路由，动态参数可匹配模板调用', () => {
    const routes = [
      { method: 'GET', path: '/api/cognitive/graph' },
      { method: 'POST', path: '/api/cognitive/traces/:id/fork' },
      { method: 'PATCH', path: '/api/media/assets/:sha256' },
      { method: 'GET', path: '/api/media/blobs/:sha256' },
    ];
    const root = fixture(routes, ['/api/cognitive/graph', '/api/media/assets/${sha}', '/api/media/blobs/${sha}']);
    const result = checkApiWiring(root);
    expect(result.missing).toEqual(['POST /api/cognitive/traces/:id/fork']);
    expect(result.ok).toBe(false);

    const fixed = fixture(routes, [
      '/api/cognitive/graph',
      '/api/cognitive/traces/${id}/fork',
      '/api/media/assets/${sha}',
      '/api/media/blobs/${sha}',
    ]);
    expect(checkApiWiring(fixed).ok).toBe(true);
  });

  it('STUDIO-06: 前端依赖锁定 @xyflow/react/react-force-graph，禁止废弃 reactflow、cytoscape 与 echarts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@xyflow/react']).toBeTruthy();
    // 工作记忆图已改为纯 SVG：保留 echarts 只会让 vendor 多背约 1 MB。
    expect(pkg.dependencies?.echarts).toBeUndefined();
    // 记忆星图已改用 react-force-graph-2d，cytoscape 全库零引用：保留只会白增安装体积。
    expect(pkg.dependencies?.cytoscape).toBeUndefined();
    expect(pkg.devDependencies?.['@types/cytoscape']).toBeUndefined();
    expect(pkg.dependencies?.reactflow).toBeUndefined();
    expect(pkg.devDependencies?.reactflow).toBeUndefined();
    // 实实在在引用的图库必须在依赖里：避免「代码引用了但 package.json 漏掉」。
    expect(pkg.dependencies?.['react-force-graph-2d']).toBeTruthy();
  });

  it('STUDIO-06: web/vite.config.ts 保持单 vendor chunk，禁止循环 TDZ 分包', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'web', 'vite.config.ts'), 'utf8');
    expect(source).toContain('manualChunks');
    expect(source).toContain("return 'vendor'");
  });

  it('STUDIO-06: 真实 src/studio 路由每条都被 web/src 调用且零僵尸路由', () => {
    const result = checkApiWiring(REPO_ROOT);
    expect(result.cognitive.length).toBeGreaterThan(0);
    expect(result.media.length).toBeGreaterThan(0);
    expect(result.missing, `僵尸路由：${result.missing.join(', ')}`).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
