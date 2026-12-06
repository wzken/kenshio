import { afterEach, describe, expect, it, vi } from 'vitest';
import { savePluginConfig } from '../../web/src/lib/utils.ts';
import { forallAsync } from '../helpers/property.ts';

describe('Studio plugin configuration saves', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the saved configuration response when activation fails', async () => {
    const body = { saved: true, activationFailed: true, restored: true, data: { enabled: false } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 409 })));
    await expect(savePluginConfig('PUT', '/api/configs/plugin:example', { data: { enabled: false } }))
      .resolves.toEqual(body);
  });

  it('keeps unsaved conflicts as errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Conflict' }, { status: 409 })));
    await expect(savePluginConfig('POST', '/api/plugins/example/config', { config: {} }))
      .rejects.toMatchObject({ status: 409, message: 'Conflict' });
  });

  it('only treats an error response as a completed save when the conflict confirms durable persistence', async () => {
    await forallAsync('Studio save distinguishes disk persistence from activation', (rng) => ({
      method: rng.pick(['PUT', 'POST'] as const),
      status: rng.pick([200, 409, 422, 500]),
      saved: rng.pick([true, true, false, undefined, 'true']),
      activationFailed: rng.pick([true, true, false, undefined, 'true']),
      restored: rng.bool(),
      value: rng.string('abcdef', 0, 8),
    }), async ({ method, status, saved, activationFailed, restored, value }) => {
      const body = { saved, activationFailed, restored, data: { value }, error: 'Test failure' };
      const response = Response.json(body, { status });
      const expected = await response.clone().json();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      const result = savePluginConfig(method, '/api/plugins/example/config', { config: { value } });
      if (status === 200 || (status === 409 && saved === true && activationFailed === true)) {
        await expect(result).resolves.toEqual(expected);
      } else {
        await expect(result).rejects.toMatchObject({ status, message: 'Test failure', data: expected });
      }
    }, { runs: 40 });
  });
});
