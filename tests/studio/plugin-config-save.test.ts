import { afterEach, describe, expect, it, vi } from 'vitest';
import { configActivationFailure, savePluginConfig } from '../../web/src/lib/utils.ts';
import { forallAsync } from '../helpers/property.ts';

describe('Studio plugin configuration saves', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('rejects an obsolete saved conflict instead of claiming the write succeeded', async () => {
    const body = { saved: true, activationFailed: true, restored: true, data: { enabled: false } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 409 })));
    await expect(savePluginConfig('PUT', '/api/configs/plugin:example', { data: { enabled: false } }))
      .rejects.toMatchObject({ status: 409, data: body });
    expect(configActivationFailure(body)).not.toContain('配置已保存');
  });

  it('keeps unsaved conflicts as errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Conflict' }, { status: 409 })));
    await expect(savePluginConfig('POST', '/api/plugins/example/config', { config: {} }))
      .rejects.toMatchObject({ status: 409, message: 'Conflict' });
  });

  it('distinguishes disk restoration from runtime recovery without claiming a successful save', async () => {
    const body = { saved: false, activationFailed: true, restored: false, diskRestored: true };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 409 })));
    const result = await savePluginConfig('POST', '/api/plugins/example/config', { config: {} });
    expect(result).toEqual(body);
    expect(configActivationFailure(result)).toContain('磁盘配置已恢复');
    expect(configActivationFailure(result)).not.toMatch(/配置已保存|已恢复原运行配置/);
    const warning = configActivationFailure({ diskRestored: false, restored: true });
    expect(warning).toContain('重启前');
    expect(warning).toContain('已恢复原运行配置');
  });

  it('only exposes typed rollback results for failed activation conflicts', async () => {
    await forallAsync('Studio save distinguishes disk persistence from activation', (rng) => ({
      method: rng.pick(['PUT', 'POST'] as const),
      status: rng.pick([200, 409, 422, 500]),
      saved: rng.pick([true, true, false, undefined, 'true']),
      activationFailed: rng.pick([true, true, false, undefined, 'true']),
      diskRestored: rng.pick([true, false, undefined, 'true']),
      restored: rng.bool(),
      value: rng.string('abcdef', 0, 8),
    }), async ({ method, status, saved, activationFailed, diskRestored, restored, value }) => {
      const body = { saved, activationFailed, diskRestored, restored, data: { value }, error: 'Test failure' };
      const response = Response.json(body, { status });
      const expected = await response.clone().json();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      const result = savePluginConfig(method, '/api/plugins/example/config', { config: { value } });
      if (status === 200 || (status === 409 && saved === false && activationFailed === true && typeof diskRestored === 'boolean')) {
        await expect(result).resolves.toEqual(expected);
      } else {
        await expect(result).rejects.toMatchObject({ status, message: 'Test failure', data: expected });
      }
    }, { runs: 40 });
  });
});
