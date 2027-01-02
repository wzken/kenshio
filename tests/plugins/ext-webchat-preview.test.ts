import { createElement, useEffect } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { DeliveryRef } from '../../web/src/views/webchat/receipts.ts';

// Node 下渲染真实抽屉，捕获预览 effect；只运行它，不挂载媒体查询或发送网络请求。
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useEffect: vi.fn() }));
const loadDelivery = vi.hoisted(() => vi.fn<(id: string, ref: DeliveryRef, signal?: AbortSignal) => Promise<Blob>>());
vi.mock('../../web/src/views/webchat/deliveries.ts', () => ({ loadDelivery }));

const showToast = vi.fn();
const ref = { cursor: 0, path: 'image.png', sha256: 'a'.repeat(64) };
async function preview(delivery = { ...ref }, sessionId = 'private:one') {
  const source = '../../web/src/components/ArtifactDrawer.tsx';
  const { ArtifactDrawer } = await import(source);
  renderToStaticMarkup(createElement(ArtifactDrawer, {
    open: true, selectedId: 'image', sessionId, showToast,
    artifacts: [{ id: 'image', title: 'image.png', kind: 'image', path: delivery.path, delivery }],
  }));
  return vi.mocked(useEffect).mock.calls.at(-1)!;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('重建相同产物不触发预览，切换会话、游标、路径或完整摘要才重新读取', async () => {
  const [, initial] = await preview();
  const unchanged = (deps?: readonly unknown[]) => initial?.length === deps?.length
    && initial?.every((value, i) => Object.is(value, deps?.[i]));
  expect(unchanged((await preview())[1])).toBe(true);
  for (const change of [{ cursor: 1 }, { path: 'other.png' }, { sha256: `${'a'.repeat(63)}b` }]) {
    expect(unchanged((await preview({ ...ref, ...change }))[1])).toBe(false);
  }
  expect(unchanged((await preview(ref, 'private:two'))[1])).toBe(false);
});

it('预览清理时中止请求，迟到的结果或错误不再创建图片或提示', async () => {
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  loadDelivery.mockResolvedValueOnce(new Blob()).mockRejectedValueOnce(new Error('已切换')).mockResolvedValueOnce(new Blob());
  for (const cursor of [0, 1]) {
    const [effect] = await preview({ ...ref, cursor });
    const cleanup = effect();
    const [session, delivery, signal] = loadDelivery.mock.calls.at(-1)!;
    expect([session, delivery]).toEqual(['private:one', { ...ref, cursor }]);
    expect(signal?.aborted).toBe(false);
    cleanup?.();
    expect(signal?.aborted).toBe(true);
    await Promise.resolve();
  }
  expect(create).not.toHaveBeenCalled();
  expect(showToast).not.toHaveBeenCalled();
  const [effect] = await preview();
  const cleanup = effect();
  await Promise.resolve();
  expect(create).toHaveBeenCalledOnce();
  cleanup?.();
  expect(revoke).toHaveBeenCalledWith('blob:preview');
});
