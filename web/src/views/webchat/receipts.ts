export interface DeliveryRef { cursor: number; path: string; sha256: string }
export interface DeliveryVersion { path: string; sha256: string; bytes: number; archived: boolean }

export interface ChatFile {
  name?: string;
  file?: string;
  url?: string;
}

interface Deliverable {
  path: string;
  title?: string;
  mime?: string;
  kind: 'markdown' | 'code' | 'image' | 'table' | 'file';
}

export interface ToolFact {
  toolName: string;
  executed: boolean;
  outcome: 'success' | 'error' | 'timeout' | 'denied' | 'cancelled';
  durationMs: number;
  actionStatus?: 'confirmed' | 'rejected' | 'unknown';
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  atomId: string;
  requestId?: string;
  cursor: number;
  snapshot?: boolean;
  images?: string[];
  audios?: string[];
  files?: ChatFile[];
  versions?: DeliveryVersion[];
  deliverables?: Deliverable[];
  reasoning?: string;
  run?: {
    tools: ToolFact[];
    omitted?: true;
    issue?: 'rejected' | 'blocked' | 'aborted' | 'failed' | 'unavailable';
    delivered?: true;
  };
  telemetry?: {
    route?: string;
    totalMs?: number;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    cacheHitRate?: number;
    tools?: string[];
  };
  ts: string;
}

export interface SendAttempt {
  sessionId: string;
  requestId: string;
  chatType: 'private' | 'group';
  text: string;
  isAtBot: true;
  quoted?: { messageId?: string; text: string; senderName: string };
  files?: Array<{ name: string; data: string } | { delivery: DeliveryRef }>;
}

export interface Receipt {
  ok?: boolean;
  sessionId?: string;
  requestId?: string;
  message?: ChatMessage;
  replies?: ChatMessage[];
  duplicate?: boolean;
  received?: boolean;
  error?: string;
}

// 只有原会话、原编号、真实用户行的保存回执能清空输入；工具进度、助手回复和 done 都不算。
export function matchesReceipt(attempt: SendAttempt, sessionId: string, message?: ChatMessage): message is ChatMessage {
  return attempt.sessionId === sessionId && message?.role === 'user' && !message.snapshot
    && message.requestId === attempt.requestId && typeof message.atomId === 'string' && !!message.atomId.trim()
    && Number.isSafeInteger(message.cursor) && message.cursor > 0;
}

export async function reconcile(attempt: SendAttempt, lookup: (url: string) => Promise<Receipt>) {
  const { sessionId, requestId } = attempt;
  const result = await lookup(`/api/ext/ext-webchat/sessions/${encodeURIComponent(sessionId)}/requests/${encodeURIComponent(requestId)}`);
  if (result.ok && result.sessionId === sessionId && result.requestId === requestId) {
    if (result.received === false && !result.message) return undefined;
    if (result.received === true && matchesReceipt(attempt, sessionId, result.message)) return result.message;
  }
  throw new Error('无法核实接收状态');
}
