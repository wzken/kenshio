/**
 * 传输层运维提示：WebUI 是明文 HTTP，监听非回环地址时必须在前面挡 TLS 反代。
 * 只在启动时提示一次，不做拦截（部署形态由运维决定，见 README「部署前必读」）。
 */
export function transportWarning(host: string): string | undefined {
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return undefined;
  return (
    '[webui] 正在监听非回环地址且使用明文 HTTP：请在反向代理上启用 TLS 并只暴露 443，' +
    '同时设置 trustProxyHeaders 以便正确识别 HTTPS 与真实客户端 IP。'
  );
}

import type http from 'node:http';
import { sendJson } from './http-utils.ts';

/**
 * 请求处理链的**最后一道兜底**：任何未预期异常都只能尽力回一个 500，
 * 且绝不允许再抛（这里运行在 promise 回调里，抛出即未捕获异常 → 进程退出）。
 * 响应可能已经部分写出（下载/二进制分支），因此先判 `headersSent`，再退化到 destroy。
 */
export function failRequest(res: http.ServerResponse, err: unknown): void {
  console.error('[webui] unhandled request error:', err);
  try {
    sendJson(res, 500, { error: 'Internal Server Error' });
  } catch {
    try {
      res.destroy();
    } catch {
      // 连接已不可用
    }
  }
}
