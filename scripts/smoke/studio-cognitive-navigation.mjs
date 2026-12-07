import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Run with node scripts/smoke/studio-cognitive-navigation.mjs.
const server = await createServer({ configFile: 'web/vite.config.ts', server: { host: '127.0.0.1', port: 0 } });
const first = 'web:private:first';
const second = 'web:private:second';
const now = Date.now();
const atom = { id: 'recall-target', content: '回忆证据正文', kind: 'claim', seq: 7, createdAt: now };
const recalls = [];
const traces = [];
const evidence = [];
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.KENSHIO_BROWSER_CHANNEL || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const browserErrors = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const scopeKey = url.searchParams.get('scopeKey');
    let json;
    switch (url.pathname) {
      case '/api/auth/status': json = { authenticated: true }; break;
      case '/api/status': json = { pages: [], routeOwners: ['memory-system', 'turn-runtime'] }; break;
      case '/api/plugins': json = { plugins: [] }; break;
      case '/api/logs/stream': await route.abort(); return;
      case '/api/cognitive/scopes': json = { scopes: [first, second].map((key) => ({ scopeKey: key, atoms: 2, lastAt: now })) }; break;
      case '/api/cognitive/graph':
        json = { nodes: scopeKey === second ? [{ ...atom, atomId: atom.id, label: '星图节点', visibility: 'private', scopeKey, isActive: true, degree: 0 }] : [], edges: [], meta: { hops: 1, maxNodes: 120, truncated: false, maxSeq: 7 } };
        break;
      case '/api/cognitive/core-blocks':
        json = { blocks: [{ key: 'profile', label: '测试记忆块', content: '测试内容', revision: 1, visibility: 'private', scopeKey }] };
        break;
      case '/api/cognitive/metrics': json = { samples: [], totals: { cachedTokens: 0, promptTokens: 0, completionTokens: 0 } }; break;
      case '/api/cognitive/recall-sandbox': {
        const request = route.request().postDataJSON();
        recalls.push(request.scopeKey);
        const atomId = request.text === 'missing' ? 'absent-target' : atom.id;
        json = { hits: [{ atomId, scopeKey: request.scopeKey, seq: 7, content: '召回测试命中', score: 0.8, visibility: 'private' }], text: '' };
        break;
      }
      case `/api/cognitive/atoms/${atom.id}/evidence`:
        evidence.push(scopeKey);
        json = { atom, evidence: [], supersedes: [] };
        break;
      case '/api/cognitive/traces': traces.push(scopeKey); json = { items: [], total: 0 }; break;
      default: json = {};
    }
    await route.fulfill({ json });
  });

  await page.goto(`${server.resolvedUrls.local[0]}#cognitive/space`);
  await page.getByRole('button', { name: '手填', exact: true }).click();
  const scope = page.getByRole('textbox', { name: '手动输入对话空间标识' });
  await scope.fill(second);
  const traceResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/cognitive/traces' && url.searchParams.get('scopeKey') === second;
  });
  await page.getByRole('button', { name: '决策链路', exact: true }).click();
  await traceResponse;
  assert.ok(traces.includes(second));

  async function openRecall(query) {
    await page.getByRole('button', { name: '工作记忆', exact: true }).click();
    await scope.waitFor();
    assert.equal(await scope.inputValue(), second);
    await page.getByPlaceholder('输入一句提问或关键词，测试能回忆起哪些记忆…').fill(query);
    await page.getByRole('button', { name: '测试回忆', exact: true }).click();
    await page.getByRole('button', { name: /召回测试命中/ }).click();
    await page.waitForURL('**/#cognitive/space');
    assert.equal(await scope.inputValue(), second);
  }

  await openRecall('target');
  await page.getByText(atom.content, { exact: true }).waitFor();
  const zoom = page.getByTestId('space-canvas').getByText(/^\d+%$/);
  await zoom.waitFor();
  assert.ok(Number.parseInt(await zoom.innerText(), 10) >= 215);
  assert.equal(evidence.at(-1), second);
  await openRecall('missing');
  await page.getByText('当前星图未包含这条记忆。可尝试清除筛选或提高节点上限。').waitFor();
  assert.deepEqual(recalls, [second, second]);
  assert.deepEqual(browserErrors, []);
  console.log('Studio cognitive navigation passed');
} finally {
  await browser?.close();
  await server.close();
}
