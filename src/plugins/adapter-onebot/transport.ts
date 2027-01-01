import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export interface OneBotTransportOptions {
  mode: 'disabled' | 'forward' | 'reverse';
  wsUrl?: string;
  reverseHost: string;
  reversePort: number;
  reversePath: string;
  accessToken: string;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  /** 正向连接握手（TCP + Upgrade）超时；超时按 error 走重连，默认 10s。 */
  handshakeTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  onReverseListening?: (port: number) => void;
  onServerError?: (err: Error) => void;
  onFrame: (rawText: string) => void;
  onConnected: () => void;
  onDisconnected: (reason: string) => void;
}

/** 反向 listen 失败的重试上限：端口占用等瞬时故障不能把适配器永久钉在离线状态。 */
export const REVERSE_LISTEN_RETRY_MAX_MS = 60_000;

interface Startup {
  resolve(): void;
  reject(error: Error): void;
}

/** 反向 listen 的指数退避：base * 2^attempt，封顶 60s（纯函数便于回归测试）。 */
export function reverseListenRetryDelay(baseMs: number, attempt: number, maxMs = REVERSE_LISTEN_RETRY_MAX_MS): number {
  const base = Math.max(1, Math.floor(Number(baseMs)) || 1000);
  const exp = Math.min(Math.max(0, Math.floor(attempt)), 16);
  return Math.min(Math.max(1, Math.floor(maxMs)), base * 2 ** exp);
}

function checkBearerAuth(req: http.IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const expected = createHash('sha256').update(expectedToken).digest();
  const matches = (candidate: string | null) => candidate !== null
    && timingSafeEqual(expected, createHash('sha256').update(candidate).digest());
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && matches(match[1].trim())) return true;
  }
  try {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    if (matches(parsed.searchParams.get('access_token'))) return true;
  } catch {
    // ignore malformed URL
  }
  return false;
}

export class OneBotWsTransport {
  private readonly opts: OneBotTransportOptions;
  private disposed = false;
  private activeSocket?: WebSocket;
  private connectingSocket?: WebSocket;
  private readonly sockets = new Set<WebSocket>();
  private disposal?: Promise<void>;
  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private reverseRetryTimer?: ReturnType<typeof setTimeout>;
  private reverseRetryAttempt = 0;

  constructor(opts: OneBotTransportOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.opts.mode === 'forward' && this.opts.wsUrl) {
      this.connectForward();
    } else if (this.opts.mode === 'reverse') {
      this.startReverseServer();
    }
  }

  startConnected(): Promise<void> {
    return new Promise((resolve, reject) => {
      const startup = { resolve, reject };
      if (this.opts.mode === 'reverse') this.startReverseServer(startup);
      else if (this.opts.mode === 'forward') this.connectForward(startup);
      else resolve();
    });
  }

  get isOpen(): boolean {
    return Boolean(this.activeSocket && this.activeSocket.readyState === WebSocket.OPEN);
  }

  disconnectChangedAccount(): void {
    if (this.activeSocket) this.closeSocketQuietly(this.activeSocket, 4001, 'OneBot account changed');
  }

  get state(): 'disabled' | 'connected' | 'listening' | 'connecting' | 'retrying' | 'unavailable' {
    if (this.opts.mode === 'disabled' || this.disposed) return 'disabled';
    if (this.isOpen) return 'connected';
    if (this.httpServer?.listening) return 'listening';
    if (this.reverseRetryTimer || this.reconnectTimer) return 'retrying';
    if (this.connectingSocket || this.httpServer) return 'connecting';
    return 'unavailable';
  }

  sendJson(payload: unknown): void {
    if (!this.activeSocket || this.activeSocket.readyState !== WebSocket.OPEN) {
      throw new Error('OneBot WebSocket is not connected');
    }
    this.activeSocket.send(JSON.stringify(payload));
  }

  resetHeartbeatWatchdog(intervalMs?: number): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    const timeoutMs =
      this.opts.heartbeatTimeoutMs ??
      (intervalMs ? Math.max(10_000, Math.floor(intervalMs * 2.5)) : 0);
    if (!timeoutMs || this.disposed) return;

    this.heartbeatTimer = setTimeout(() => {
      if (this.activeSocket && this.activeSocket.readyState === WebSocket.OPEN) {
        this.activeSocket.close(4000, 'Heartbeat timeout');
      }
    }, timeoutMs);
  }

  private closeSocketQuietly(ws: WebSocket, code: number, reason: string): void {
    try {
      if (ws.readyState === WebSocket.CONNECTING) {
        if (ws.listenerCount('error') === 0) {
          ws.on('error', () => {});
        }
        ws.terminate();
      } else if (ws.readyState === WebSocket.OPEN) {
        ws.close(code, reason);
      }
    } catch {
      // ignore close error
    }
  }

  dispose(): Promise<void> {
    return this.disposal ??= this.close();
  }

  private async close(): Promise<void> {
    this.disposed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.reverseRetryTimer) {
      clearTimeout(this.reverseRetryTimer);
      this.reverseRetryTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.opts.onDisconnected('adapter-onebot disposed');

    this.connectingSocket = undefined;
    this.activeSocket = undefined;
    await Promise.all([
      this.teardownReverseServer(),
      ...Array.from(this.sockets, (ws) => new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', resolve);
        ws.terminate();
      })),
    ]);
  }

  private trackSocket(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.once('close', () => { this.sockets.delete(ws); });
  }

  private attachSocket(ws: WebSocket): void {
    const prev = this.activeSocket;
    this.activeSocket = ws;
    if (this.connectingSocket && this.connectingSocket !== ws) {
      const prevConnecting = this.connectingSocket;
      this.connectingSocket = undefined;
      this.closeSocketQuietly(prevConnecting, 1000, 'Replaced by newer OneBot connection');
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (prev && prev !== ws) {
      // 旧 socket 的 close 会被代际检查过滤，必须现在结算旧请求。
      this.opts.onDisconnected('Replaced by newer OneBot connection');
      this.closeSocketQuietly(prev, 1000, 'Replaced by newer OneBot connection');
    }
    this.reconnectAttempt = 0;

    ws.on('message', (data) => {
      if (this.activeSocket !== ws) return;
      const text = typeof data === 'string' ? data : data.toString('utf8');
      this.opts.onFrame(text);
    });

    ws.on('close', () => {
      if (this.activeSocket === ws) {
        this.activeSocket = undefined;
        if (this.heartbeatTimer) {
          clearTimeout(this.heartbeatTimer);
          this.heartbeatTimer = undefined;
        }
        this.opts.onDisconnected('OneBot WebSocket closed');
        if (!this.disposed && this.opts.mode === 'forward') {
          this.scheduleReconnect();
        }
      }
    });

    ws.on('error', (err) => {
      console.error('[adapter-onebot] WebSocket error:', err.message);
    });

    this.opts.onConnected();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(
      this.opts.reconnectMaxMs,
      this.opts.reconnectBaseMs * Math.pow(2, this.reconnectAttempt),
    );
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectForward();
    }, delay);
  }

  private connectForward(startup?: Startup): void {
    if (this.disposed || !this.opts.wsUrl) {
      startup?.reject(new Error('OneBot forward WebSocket URL is missing or the transport is closed'));
      return;
    }
    if (this.connectingSocket && this.connectingSocket.readyState === WebSocket.CONNECTING) {
      const prevConnecting = this.connectingSocket;
      this.connectingSocket = undefined;
      this.closeSocketQuietly(prevConnecting, 1000, 'Replaced by newer reconnect attempt');
    }
    const headers: Record<string, string> = {};
    if (this.opts.accessToken) {
      headers.Authorization = `Bearer ${this.opts.accessToken}`;
    }
    // handshakeTimeout 覆盖 TCP 已连但 Upgrade 被挂住的情况：没有它，正向连接会永久 CONNECTING，
    // 既不 onConnected 也不触发重连，适配器等于静默离线。
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.wsUrl, {
        headers,
        handshakeTimeout: this.opts.handshakeTimeoutMs ?? 10_000,
      });
    } catch {
      const error = new Error('OneBot forward WebSocket URL is invalid');
      if (startup) startup.reject(error);
      else throw error;
      return;
    }
    this.trackSocket(ws);
    this.connectingSocket = ws;
    ws.once('open', () => {
      if (this.connectingSocket === ws) {
        this.connectingSocket = undefined;
      }
      if (this.disposed) {
        this.closeSocketQuietly(ws, 1000, 'Plugin unloading');
        return;
      }
      this.attachSocket(ws);
      startup?.resolve();
    });
    ws.once('error', (err) => {
      if (this.connectingSocket === ws) {
        this.connectingSocket = undefined;
        if (ws.readyState !== WebSocket.OPEN && !this.disposed) {
          // 握手阶段失败（含 handshakeTimeout）同样按 error 处理并退避重连。
          if (!startup) {
            console.error('[adapter-onebot] forward WebSocket connect error:', err.message);
            this.scheduleReconnect();
          }
        }
      }
      startup?.reject(new Error('OneBot forward WebSocket handshake failed'));
    });
    if (startup) ws.once('close', () => startup.reject(new Error('OneBot forward WebSocket closed during startup')));
  }

  /** 关闭当前反向服务端实例；供 dispose 与 listen 失败后的重建复用。 */
  private async teardownReverseServer(): Promise<void> {
    const wss = this.wss;
    const server = this.httpServer;
    this.wss = undefined;
    this.httpServer = undefined;
    await Promise.all([
      wss && new Promise<void>((resolve) => wss.close(() => resolve())),
      server && new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    ]);
  }

  private scheduleReverseRetry(): void {
    if (this.disposed || this.reverseRetryTimer) return;
    const delay = reverseListenRetryDelay(this.opts.reconnectBaseMs, this.reverseRetryAttempt);
    this.reverseRetryAttempt += 1;
    console.error(
      `[adapter-onebot] reverse WS listen failed (${this.opts.reverseHost}:${this.opts.reversePort}), retrying in ${delay}ms`,
    );
    this.reverseRetryTimer = setTimeout(() => {
      this.reverseRetryTimer = undefined;
      if (this.disposed) return;
      void this.teardownReverseServer().then(() => this.startReverseServer()).catch((error) => {
        console.error('[adapter-onebot] reverse WS retry failed:', error);
      });
    }, delay);
  }

  private startReverseServer(startup?: Startup): void {
    if (this.disposed) {
      startup?.reject(new Error('OneBot reverse WebSocket transport is closed'));
      return;
    }
    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;
    wss.on('error', (err) => {
      console.error('[adapter-onebot] WebSocketServer error:', err.message);
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required');
    });
    this.httpServer = server;

    server.on('error', (err) => {
      console.error(
        `[adapter-onebot] reverse WS server error (${this.opts.reverseHost}:${this.opts.reversePort}):`,
        err.message,
      );
      this.opts.onServerError?.(err);
      // 仅「尚未监听成功」的错误走退避重启；运行期错误不替换正在工作的服务端。
      if (!server.listening) {
        if (startup) startup.reject(err);
        else this.scheduleReverseRetry();
      }
    });
    if (startup) server.once('close', () => startup.reject(new Error('OneBot reverse WebSocket closed during startup')));

    server.on('upgrade', (req, socket, head) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      if (pathname !== this.opts.reversePath) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (!checkBearerAuth(req, this.opts.accessToken)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.trackSocket(ws);
        this.attachSocket(ws);
      });
    });

    server.listen(this.opts.reversePort, this.opts.reverseHost, () => {
      this.reverseRetryAttempt = 0;
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : this.opts.reversePort;
      startup?.resolve();
      this.opts.onReverseListening?.(boundPort);
    });
  }
}
