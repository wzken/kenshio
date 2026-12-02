import { describe, expect, it, vi } from 'vitest';
import { readResponseBytesBounded } from '../src/runtime/net-guard.ts';

describe('流式响应体限流', () => {
  it('无 Content-Length 的超大 chunked 流超过上限时立即 cancel', async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(6));
      },
      cancel(reason) {
        cancel(reason);
      },
    });
    const response = new Response(stream, { headers: { 'content-type': 'image/png' } });

    await expect(readResponseBytesBounded(response, 10)).rejects.toThrow('响应体超过上限');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulls).toBe(2);
  });

  it('伪造的较小 Content-Length 不能绕过流式上限', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4));
        controller.enqueue(new Uint8Array(8));
      },
      cancel(reason) {
        cancel(reason);
      },
    });
    const response = new Response(stream, { headers: { 'content-length': '4' } });

    await expect(readResponseBytesBounded(response, 10)).rejects.toThrow('响应体超过上限');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('Content-Length 已声明超限时拒绝且不读取响应体', async () => {
    let readBody = false;
    const response = {
      headers: new Headers({ 'content-length': '11' }),
      get body() {
        readBody = true;
        return null;
      },
    } as unknown as Response;

    await expect(readResponseBytesBounded(response, 10)).rejects.toThrow('响应体超过上限');
    expect(readBody).toBe(false);
  });

  it('上限内的流按顺序拼接返回', async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from([1, 2]));
        controller.enqueue(Uint8Array.from([3, 4, 5]));
        controller.close();
      },
    }));

    await expect(readResponseBytesBounded(response, 5)).resolves.toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
  });
});
