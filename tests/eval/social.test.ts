import { spawnSync } from 'node:child_process';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runSocialEval, SOCIAL_CATEGORIES } from '../../src/eval/social.ts';
import { decideSocial } from '../../src/shared/social-scene.ts';

it('grades the real local policy offline, with reproducible synthetic inputs and labelled contrasts', () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline evaluation'));
  onTestFinished(() => { network.mockRestore(); });
  const report = runSocialEval();
  expect(report).toEqual(runSocialEval());
  expect(network).not.toHaveBeenCalled();
  expect(report.scope).toBe('synthetic-local-decision-only');
  expect(report.cases).toBeGreaterThanOrEqual(64);
  expect(report.trials.filter(row => row.lines > 1).length).toBeGreaterThan(35);
  expect(new Set(report.trials.map(row => row.id)).size).toBe(report.cases);
  expect(report.byCategory.map(row => row.category)).toEqual(Object.keys(SOCIAL_CATEGORIES));
  expect(report.byCategory.every(row => row.total > 0)).toBe(true);
  expect(report.byCategory.reduce((n, row) => n + row.total, 0)).toBe(report.cases);
  expect(report.failures).toEqual([]);
  expect(new Set(report.trials.map(row => row.action))).toEqual(new Set([
    'silent', 'wait', 'react', 'repeat', 'break', 'banter', 'ask', 'meme', 'chat', 'task',
  ]));
  expect(report.passed).toBe(report.cases);
  for (const metric of Object.values(report.metrics)) {
    expect(metric.total).toBeGreaterThan(0);
    expect(metric.errors).toBe(0);
  }
  const game = report.trials.filter(row => row.id.startsWith('persona/') && row.id.endsWith('-game'));
  expect(game).toHaveLength(3);
  expect(new Set(game.map(row => row.last)).size).toBe(1);
  expect(game.filter(row => row.action !== 'silent').map(row => row.persona)).toEqual(['gamer']);
});

it('rejects blanket silence, indiscriminate engagement, unlicensed media and corrupted echo text', () => {
  const quiet = runSocialEval(input => ({ action: 'silent', reason: 'always quiet', expiresAt: input.scene.expiresAt }));
  expect(quiet.metrics.missedResponses.errors).toBe(quiet.metrics.missedResponses.total);
  expect(quiet.metrics.missedTasks.errors).toBe(quiet.metrics.missedTasks.total);
  expect(quiet.passed).toBeLessThan(quiet.cases);
  const intrusive = runSocialEval(input => ({ action: 'meme', reason: 'always participate', expiresAt: input.scene.expiresAt }));
  for (const metric of [intrusive.metrics.interruptions, intrusive.metrics.wrongTarget, intrusive.metrics.staleResponses]) {
    expect(metric.errors).toBe(metric.total);
  }
  expect(intrusive.failures.some(row => row.errors.includes('选择了未许可的媒体动作'))).toBe(true);
  const changed = runSocialEval(input => {
    const next = decideSocial(input);
    return next.action === 'repeat' ? { ...next, text: '不是原句' } : next;
  });
  expect(changed.failures.some(row => row.id === 'persona/playful-echo')).toBe(true);
});

it('outputs one JSON document and refuses paths or unknown flags', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/eval-social.mjs', ...args], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 15_000,
  });
  const result = run('--json');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(runSocialEval());
  expect(run('--input', 'not-a-fixture').status).toBe(2);
}, 35_000);
