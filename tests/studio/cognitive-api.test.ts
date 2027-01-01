import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { describe, expect, it, vi } from 'vitest';
import type { Context } from '../../src/contracts.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';
import { COGNITIVE_ROUTES, CONVERSATION_ROUTES, createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { registerConversationStudio, registerMemoryStudio } from '../../src/studio/memory-registration.ts';
import { FLOW_ROUTES } from '../../src/studio/flow-api.ts';
import { PROACTIVE_ROUTES, createProactiveApi } from '../../src/studio/proactive-api.ts';
import { createProactiveConfigStore } from '../../src/ledger/proactive-config.ts';
import { apply as applyMediaStudio } from '../../src/studio/media-registration.ts';
import type {} from '../../src/studio/types.ts';

const cognitiveRoutes = [...COGNITIVE_ROUTES, ...FLOW_ROUTES, ...PROACTIVE_ROUTES];

describe('STUDIO-01 统一认知 API 路由规范与边界', () => {
  it('registers every declared memory route under its exclusive owner with no plugin page', () => {
    const registerPage = vi.fn();
    const registerRoute = vi.fn();
    const ctx = { webui: { registerPage, registerRoute } } as unknown as Context;
    registerConversationStudio(ctx);
    registerMemoryStudio(ctx);

    expect(registerPage).not.toHaveBeenCalled();
    expect(registerRoute).toHaveBeenCalledTimes(COGNITIVE_ROUTES.length);
    for (const route of COGNITIVE_ROUTES) {
      const owner = CONVERSATION_ROUTES.includes(route) ? 'conversation-core' : 'memory-system';
      expect(registerRoute).toHaveBeenCalledWith(owner, route.method, route.path, expect.any(Function));
    }
  });

  it('STUDIO-01: 媒体 Studio 插件导出生命周期入口', () => {
    expect(typeof applyMediaStudio).toBe('function');
  });
  it('STUDIO-01: /api/cognitive/* 路由无重复且全部挂主鉴权/CSRF', () => {
    expect(cognitiveRoutes.length).toBeGreaterThan(0);
    const keys = new Set(cognitiveRoutes.map((route) => `${route.method} ${route.path}`));
    expect(keys.size).toBe(cognitiveRoutes.length);
    for (const route of cognitiveRoutes) {
      expect(route.path.startsWith('/api/cognitive/')).toBe(true);
      expect(route.path.startsWith('/api/ext/')).toBe(false);
      expect(route.auth).toBe('session');
      expect(route.csrf).toBe(route.method === 'GET' ? 'none' : 'same-origin');
    }
  });

  it('STUDIO-01: 路由白名单覆盖 Space/WM/Flow 三类端点', () => {
    const paths = new Set<string>(cognitiveRoutes.map((route) => route.path));
    for (const path of [
      '/api/cognitive/graph',
      '/api/cognitive/atoms/:id/evidence',
      '/api/cognitive/supersede/:linkId/rollback',
      '/api/cognitive/core-blocks',
      '/api/cognitive/metrics',
      '/api/cognitive/recall-lab', '/api/cognitive/retention', '/api/cognitive/dream-center',
      '/api/cognitive/connection', '/api/cognitive/care', '/api/cognitive/memory-eval', '/api/cognitive/memory-cost',
      '/api/cognitive/proactive',
      '/api/cognitive/followups',
      '/api/cognitive/topology',
      '/api/cognitive/traces',
      '/api/cognitive/traces/:id',
      '/api/cognitive/traces/:id/fork',
      '/api/cognitive/claims',
      '/api/cognitive/claims/:atomId/forget',
      '/api/cognitive/distill',
      '/api/cognitive/members',
      '/api/cognitive/core-blocks',
      '/api/cognitive/health',
    ]) {
      expect(paths.has(path), `缺少路由 ${path}`).toBe(true);
    }
  });

  it('STUDIO-01: 未知路由与非法方法返回 JSON 错误而非抛栈', async () => {
    const db = openLedgerDb();
    try {
      const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
      const unknown = await api.handle({ method: 'GET', path: '/api/cognitive/nope' });
      expect(unknown.status).toBe(404);
      expect(unknown.body).toMatchObject({ error: expect.any(String) });
      const wrongMethod = await api.handle({ method: 'POST', path: '/api/cognitive/graph' });
      expect(wrongMethod.status).toBe(405);
    } finally {
      db.close();
    }
  });

  it('STUDIO-01: 非法 URL 编码返回 400 而不是 500', async () => {
    const db = openLedgerDb();
    try {
      const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
      const response = await api.handle({
        method: 'GET',
        path: '/api/cognitive/atoms/%E0%A4%A/evidence',
        query: { scopeKey: 'qq:group:100' },
      });
      expect(response.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it('STUDIO-01: metrics 仅投影统计列并限制 20000 条', async () => {
    const db = openLedgerDb();
    try {
      const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
      const insert = db.prepare(
        `INSERT INTO turn_traces (
          id, impulse_id, scope_key, route, segment_tokens, prompt_tokens,
          completion_tokens, cached_tokens, impulse_json, outcome, started_at, finished_at
        ) VALUES (?, ?, 'qq:group:100', 'chat', '[1,2,3,4]', 10, 20, 5, ?, 'committed', ?, ?)`,
      );
      const base = Date.now() - 20_100_000;
      db.transaction(() => {
        for (let index = 0; index < 20_001; index += 1) {
          insert.run(
            `trace-${index}`,
            `impulse-${index}`,
            JSON.stringify({ injected: 'x'.repeat(1024) }),
            base + index,
            base + index + 10,
          );
        }
      })();

      const response = await api.handle({
        method: 'GET',
        path: '/api/cognitive/metrics',
        query: { days: '365' },
      });
      expect(response.status).toBe(200);
      const body = response.body as {
        samples: Array<Record<string, unknown>>;
        totals: Record<string, number>;
      };
      expect(body.samples).toHaveLength(20_000);
      expect(Object.keys(body.samples[0]!).sort()).toEqual([
        'cachedTokens',
        'completionTokens',
        'outcome',
        'promptTokens',
        'segmentTokens',
        'startedAt',
        'traceId',
      ]);
      expect(body.totals).toEqual({
        cachedTokens: 100_000,
        promptTokens: 200_000,
        completionTokens: 400_000,
      });
    } finally {
      db.close();
    }
  });

  it('STUDIO-01: claims 拒绝与作用域不自洽的 visibility', async () => {
    const db = openLedgerDb();
    try {
      const api = createCognitiveApi({ db, cognitive: createCognitiveLedger(db) });
      const groupLeak = await api.handle({
        method: 'POST',
        path: '/api/cognitive/claims',
        body: {
          scopeKey: 'qq:group:100',
          visibility: 'private',
          content: '群里的私有声明',
        },
      });
      expect(groupLeak.status).toBe(400);
      const privateLeak = await api.handle({
        method: 'POST',
        path: '/api/cognitive/claims',
        body: {
          scopeKey: 'qq:private:u1',
          visibility: 'group_shared',
          content: '私聊里的群共享声明',
        },
      });
      expect(privateLeak.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it('STUDIO-01: followups/proactive 按隐私墙剔除不可见 directive', async () => {
    const db = openLedgerDb();
    try {
      const api = createProactiveApi(db, createCognitiveLedger(db).privacy, createProactiveConfigStore(db));
      seedAtom(db, {
        id: 'visible-followup',
        kind: 'directive',
        scopeKey: 'qq:group:100',
        visibility: 'group_shared',
        directiveJson: JSON.stringify({ kind: 'followup', dueAt: Date.now(), reason: '可见' }),
      });
      seedAtom(db, {
        id: 'private-followup',
        kind: 'directive',
        scopeKey: 'qq:group:100',
        visibility: 'private',
        directiveJson: JSON.stringify({ kind: 'followup', dueAt: Date.now(), reason: '不可见' }),
      });
      seedAtom(db, {
        id: 'private-utterance',
        kind: 'utterance',
        scopeKey: 'qq:group:100',
        visibility: 'private',
        authorId: 'u1',
      });

      const followups = await api.handle({
        method: 'GET',
        path: '/api/cognitive/followups',
        query: { scopeKey: 'qq:group:100' },
      });
      expect(followups.status).toBe(200);
      expect(
        (followups.body as { items: Array<{ atomId: string }> }).items.map((item) => item.atomId),
      ).toEqual(['visible-followup']);

      const proactive = await api.handle({
        method: 'GET',
        path: '/api/cognitive/proactive',
        query: { scopeKey: 'qq:group:100' },
      });
      expect(proactive.status).toBe(200);
      const body = proactive.body as {
        telemetry: { lastHumanAt: number | null; pendingDirectives: Array<{ atomId: string }> };
      };
      expect(body.telemetry.lastHumanAt).toBeNull();
      expect(body.telemetry.pendingDirectives.map((item) => item.atomId)).toEqual([
        'visible-followup',
      ]);
    } finally {
      db.close();
    }
  });
});
