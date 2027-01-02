import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, onTestFinished } from 'vitest';
import { Context, type WebuiService } from '../../src/contracts.ts';
import * as pipeline from '../../src/engine/pipeline.ts';
import * as governance from '../../src/plugins/governance/index.ts';
import * as sessionRules from '../../plugins/ext-session-rules.ts';

const panel = '../../web/src/views/SessionRulesPanel.tsx';

async function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-rule-sources-'));
  const ctx = new Context();
  onTestFinished(async () => {
    try { await ctx.root.fiber.dispose(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
  const routes = new Map<string, Parameters<WebuiService['registerRoute']>[3]>();
  const webui: WebuiService = {
    registerPage: () => () => {}, isAuthDisabled: () => false,
    registerRoute(_plugin, method, route, handler) {
      routes.set(`${method} ${route}`, handler);
      return () => routes.delete(`${method} ${route}`);
    },
    registerAction: () => () => {}, registerAuthHook: () => () => {}, invalidateSessions() {},
  };
  ctx.provide('webui', webui);
  await ctx.plugin(pipeline, {});
  await ctx.plugin(governance, { dataDir, defaultRateLimitPerMin: 17 });
  await ctx.plugin(sessionRules, {});
  const simulate = async (sessionId: string, chatType = 'group') =>
    routes.get('POST /simulate')!({ body: { sessionId, chatType } }, {});
  const active = async () => (await routes.get('GET /active')!({}, {}) as { sessions: { sessionId: string }[] }).sessions;
  return { ctx, gov: ctx.governance, simulate, active };
}

it('reports field owners for mixed inheritance without changing the rule or exposing variable contents in the preview', async () => {
  const { gov, simulate } = await fixture();
  const sessionId = 'qq-work:group:42';
  gov.upsertRule({ sessionId: '*', mode: 'deny', rateLimitPerMin: 7 });
  gov.upsertRule({ sessionId: 'group:*', wakeMode: 'at_only', rateLimitPerMin: 0,
    disabledPlugins: ['ext-session-rules'], modelOverride: { uid: 'group-model' }, personaId: 'same', variables: { a: 'inherited' } });
  gov.upsertRule({ sessionId, inheritPolicy: true, mode: 'deny', wakeMode: 'always', rateLimitPerMin: 1,
    disabledPlugins: ['other'], personaId: 'same', variables: { b: 'private-value' } });
  const before = structuredClone(gov.listRules());
  const result = await simulate(sessionId);
  expect(result).toMatchObject({
    matchedRule: sessionId,
    rule: gov.getRule(sessionId, 'group'),
    sources: { mode: 'group:*', wakeMode: 'group:*', rateLimitPerMin: 'group:*', disabledPlugins: 'group:*',
      modelOverride: 'group:*', personaId: sessionId, variables: sessionId },
    effective: { mode: 'allow', wakeMode: 'at_only', rateLimitPerMin: 0, disabledPlugins: ['ext-session-rules'],
      blockedTools: ['session_sid'], modelUid: 'group-model', personaId: 'same', variableCount: 1 },
  });
  expect(gov.listRules()).toEqual(before);
  const { RuleSimulationResult } = await import(panel);
  const html = renderToStaticMarkup(createElement(RuleSimulationResult, { result }));
  expect(html).toMatch(/唤醒.*仅 @ .*群聊通配/);
  expect(html).toMatch(/模型覆盖.*group-model.*群聊通配/);
  expect(html).toMatch(/人格覆盖.*same.*会话专属/);
  expect(html).toContain('不限流');
  expect(html).toContain('session_sid');
  expect(html).toContain('不代表历史回合');
  expect(html).not.toContain('private-value');
});

it('does not fill a missing field from a shadowed wildcard or disabled rule', async () => {
  const { gov, simulate } = await fixture();
  const sessionId = 'private:1';
  const { RuleSimulationResult } = await import(panel);
  const defaults = await simulate(sessionId, 'private');
  expect(defaults).toMatchObject({ matchedRule: null, sources: { mode: null, rateLimitPerMin: null, modelOverride: null, personaId: null } });
  const preview = renderToStaticMarkup(createElement(RuleSimulationResult, { result: defaults }));
  expect(preview).toContain('17 次/分');
  expect(preview).toContain('治理默认');
  expect(preview).toContain('无规则覆盖');
  gov.upsertRule({ sessionId: '*', mode: 'deny', personaId: 'global', rateLimitPerMin: 4 });
  gov.upsertRule({ sessionId: 'private:*', wakeMode: 'always' });
  gov.upsertRule({ sessionId, inheritPolicy: true, modelOverride: { uid: 'local' } });
  const inherited = await simulate(sessionId, 'private');
  expect(inherited).toMatchObject({
    sources: { mode: 'private:*', wakeMode: 'private:*', personaId: null, rateLimitPerMin: null, modelOverride: sessionId },
    effective: { mode: 'allow', rateLimitPerMin: 17, personaId: null },
  });
  expect(renderToStaticMarkup(createElement(RuleSimulationResult, { result: inherited }))).toContain('私聊通配（private:*）');
  gov.upsertRule({ sessionId: 'private:*', enabled: false });
  expect(await simulate(sessionId, 'private')).toMatchObject({
    sources: { mode: '*', personaId: '*', rateLimitPerMin: '*', modelOverride: sessionId },
    effective: { mode: 'deny', rateLimitPerMin: 4, personaId: 'global' },
  });
  gov.upsertRule({ sessionId, mode: 'allow' });
  expect(await simulate(sessionId, 'private')).toMatchObject({
    sources: { mode: sessionId, personaId: null, rateLimitPerMin: null, modelOverride: null },
    effective: { mode: 'allow', rateLimitPerMin: 17, personaId: null },
  });
  gov.upsertRule({ sessionId, inheritPolicy: true, personaId: 'local' });
  gov.deleteRule('*');
  expect(await simulate(sessionId, 'private')).toMatchObject({
    sources: { mode: null, wakeMode: null, personaId: sessionId, disabledPlugins: null, variables: null },
    effective: { mode: 'allow', wakeMode: 'inherit', rateLimitPerMin: 17 },
  });
});

it('labels active sessions by the current exact, chat-type, global or default match', async () => {
  const { ctx, gov, active } = await fixture();
  const { ActiveRuleLabel } = await import(panel);
  const sessionId = 'group:42';
  await ctx.pipeline.runGuards({ platform: 'onebot', sessionId, chatType: 'group', groupId: '42', senderId: '7',
    senderName: '测试', isAtBot: true, isReplyToBot: false, text: '测试', reply: async () => {} });
  const label = async () => {
    const [session] = await active();
    expect(session?.sessionId).toBe(sessionId);
    return renderToStaticMarkup(createElement(ActiveRuleLabel, { session }));
  };
  expect(await label()).toBe('治理默认');
  gov.upsertRule({ sessionId: '*' });
  expect(await label()).toBe('全局通配（*）');
  gov.upsertRule({ sessionId: 'group:*' });
  gov.upsertRule({ sessionId, enabled: false });
  expect(await label()).toBe('群聊通配（group:*）');
  gov.upsertRule({ sessionId, inheritPolicy: true, personaId: 'local' });
  expect(await label()).toBe('会话专属 · 继承治理策略');
  gov.upsertRule({ sessionId });
  expect(await label()).toBe('会话专属');
});
