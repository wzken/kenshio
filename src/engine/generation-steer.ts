import type { ChatRequest, ChatResult, LlmService } from '../contracts.ts';
import type { SteerInjection, SteerReceipt } from './actor.ts';
import { createDeadline, raceWithSignal } from './timeout.ts';

/** One per turn. Only the pre-tool model call installs a receiver, never a tool
 * or delivery. Visibility is reported AFTER the runner's preview policy. */
export class GenerationSteer {
  private visible = false;
  private receive?: (item: SteerInjection) => void;
  private available?: () => boolean;

  private readonly discardPreview: () => void;

  constructor(discardPreview: () => void) { this.discardPreview = discardPreview; }

  presented(): void { this.visible = true; }

  canCommit(): boolean { return !this.visible && this.available?.() === true; }

  offer(receipt: SteerReceipt): boolean {
    if (!this.receive || !this.canCommit()) return false;
    const item = receipt.claim?.();
    if (!item) return false;
    this.receive(item);
    return true;
  }

  /** Only an admitted amendment can supersede a request. Keep the caller's
   * deadline alive through validation and retain any already-reported usage. */
  async chat(
    llm: LlmService,
    request: ChatRequest & { signal: AbortSignal },
    expiresAt: number,
    canRestart: () => boolean,
    inject: (text: string) => void,
  ): Promise<{ result: ChatResult } | { superseded: true; usage: ChatResult['usage'] }> {
    const replaced = new AbortController();
    const ended = new AbortController();
    const signal = AbortSignal.any([request.signal, replaced.signal]);
    const lifetime = AbortSignal.any([request.signal, ended.signal]);
    const queue: SteerInjection[] = [];
    let checking: Promise<void> | undefined;
    // Hold previews, not model output, while a guard is running. On overflow
    // abandon preview rather than display a partial, unreviewed fragment.
    let held: Parameters<NonNullable<ChatRequest['onDelta']>>[0][] = [];
    let chars = 0;
    let muted = false;
    let finished = false;
    const onDelta: NonNullable<ChatRequest['onDelta']> = chunk => {
      if (finished || signal.aborted || muted) return;
      if (!checking) return request.onDelta?.(chunk);
      chars += (chunk.text?.length ?? 0) + (chunk.reasoning?.length ?? 0);
      if (chars <= 16_384 && held.length < 256) held.push({ ...chunk });
      else { muted = true; held = []; this.discardPreview(); }
    };
    const drain = async () => {
      // One bounded wait for the whole burst; the actor also caps admissions.
      const wait = Math.min(4_000, Math.max(1, Math.floor((expiresAt - performance.now()) / 2)));
      const guard = createDeadline(lifetime, wait, 'STEER_GUARD');
      try {
        while (queue.length) {
          const item = queue.shift()!;
          try {
            if (guard.signal.aborted || !this.canCommit()) continue;
            await raceWithSignal(Promise.resolve(item.commit(guard.signal, () => {
              inject(`[同用户追问] ${JSON.stringify(item.text)}`);
              item.resolve(true);
              this.discardPreview();
              replaced.abort();
            })), guard.signal);
          } catch { /* A failed admission must not cancel the original question. */ }
          finally { item.resolve(false); }
        }
      } finally {
        guard.dispose();
        checking = undefined;
        if (!signal.aborted && !lifetime.aborted) {
          const frames = held;
          held = [];
          chars = 0;
          for (const frame of frames) {
            try { request.onDelta?.(frame); } catch { break; }
          }
        }
      }
    };
    this.available = () => !lifetime.aborted && canRestart() && performance.now() < expiresAt;
    this.receive = item => {
      queue.push(item);
      // Install the pending fence synchronously before invoking any guard.
      checking ??= Promise.resolve().then(drain);
    };
    try {
      let result: ChatResult | undefined;
      try {
        result = await raceWithSignal(llm.chat({ ...request, signal, ...(request.onDelta ? { onDelta } : {}) }), signal);
      } catch (error) {
        if (!replaced.signal.aborted) throw error;
      } finally {
        finished = true;
      }
      if (result?.finishReason === 'content_filter') return { result };
      // A completion/tool proposal racing an already-running guard must wait
      // for its verdict. Neither side can outlive the original LLM deadline.
      while (checking) await raceWithSignal(checking, request.signal);
      request.signal.throwIfAborted();
      if (replaced.signal.aborted) return { superseded: true, usage: result?.usage };
      if (!result) throw new Error('模型未返回结果');
      return { result };
    } finally {
      this.receive = undefined;
      this.available = undefined;
      ended.abort();
    }
  }
}
