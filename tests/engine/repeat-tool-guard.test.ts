import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../src/engine/canonical-json.ts';
import {
  RepeatToolGuard,
  softLandingReminder,
} from '../../src/engine/repeat-tool-guard.ts';

describe('repeat tool guard', () => {
  it('canonicalJson 深键排序，不受对象键顺序影响', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(canonicalJson({ list: [{ y: 1, x: 2 }] })).toBe(
      canonicalJson({ list: [{ x: 2, y: 1 }] }),
    );
  });

  it('同参连续第 3/5/8 次追加提醒', () => {
    const guard = new RepeatToolGuard();
    const counts: Array<number> = [];
    for (let index = 0; index < 8; index += 1) {
      const observation = guard.record('search', { q: 'cat', page: 1 });
      counts.push(observation.repeatCount);
      if (index === 2 || index === 4 || index === 7) {
        expect(observation.reminder).toContain(`连续第 ${index + 1} 次`);
        expect(observation.reminder).toContain('换一种做法');
      } else {
        expect(observation.reminder).toBeUndefined();
      }
    }
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('参数变化后重新计数', () => {
    const guard = new RepeatToolGuard();
    expect(guard.record('search', { q: 'a' }).reminder).toBeUndefined();
    expect(guard.record('search', { q: 'a' }).reminder).toBeUndefined();
    expect(guard.record('search', { q: 'b' }).repeatCount).toBe(1);
    expect(guard.record('search', { q: 'b' }).repeatCount).toBe(2);
    expect(guard.record('search', { q: 'b' }).reminder).toBeDefined();
  });

  it('轮询工具豁免', () => {
    const guard = new RepeatToolGuard({ pollingTools: ['get_job_status'] });
    for (let index = 0; index < 8; index += 1) {
      const observation = guard.record('get_job_status', { id: 'job-1' });
      expect(observation.repeatCount).toBe(0);
      expect(observation.reminder).toBeUndefined();
    }

    const custom = new RepeatToolGuard({ isPollingTool: (name) => name.startsWith('poll_') });
    for (let index = 0; index < 8; index += 1) {
      expect(custom.record('poll_weather', {}).reminder).toBeUndefined();
    }
  });

  it('maxToolTurns >= 4 时在倒数第二轮追加软着陆提示', () => {
    expect(softLandingReminder(6, 5)).toContain('接近上限');
    expect(softLandingReminder(4, 3)).toContain('接近上限');
    expect(softLandingReminder(6, 4)).toBeUndefined();
    expect(softLandingReminder(3, 2)).toBeUndefined();
  });
});
