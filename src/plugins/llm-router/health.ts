import { hash } from 'node:crypto';
import { canonicalJson } from '../../engine/canonical-json.ts';
import type { LlmErrorCode } from './openai-driver.ts';

const TRANSIENT = new Set<LlmErrorCode>(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']);
const COOLDOWN_MS = 30_000;
const FAILURE_WINDOW_MS = 5 * 60_000;

/** A slot belongs to one concrete model configuration, not to a role, session or endpoint family. */
export class CandidateHealth {
  readonly identity: string;
  private failures = 0;
  private failedAt = 0;
  private cooldownUntil = 0;
  probing = false;

  constructor(identity: string) {
    this.identity = identity;
  }

  get limited(): boolean { return this.cooldownUntil > 0; }
  get available(): boolean { return !this.probing && this.cooldownUntil <= Date.now(); }

  record(code?: LlmErrorCode, retryAfterMs = 0): void {
    if (!code) {
      this.failures = this.cooldownUntil = 0;
      return;
    }
    if (!TRANSIENT.has(code)) return;
    const now = Date.now();
    if (!this.limited && now - this.failedAt > FAILURE_WINDOW_MS) this.failures = 0;
    this.failedAt = now;
    if (++this.failures >= 2) this.cooldownUntil = now + Math.max(COOLDOWN_MS, Math.min(retryAfterMs, FAILURE_WINDOW_MS));
  }
}

export interface Candidate { uid: string; health: CandidateHealth }

export class RouteHealth {
  private readonly slots = new Map<string, CandidateHealth>();

  candidate(uid: string, config: unknown): Candidate {
    // Store neither credentials nor complete configuration snapshots. In-flight calls keep
    // their old slot when the operator replaces an endpoint, credential or model override.
    const identity = hash('sha256', canonicalJson(config));
    let health = this.slots.get(uid);
    if (health?.identity !== identity) {
      health = new CandidateHealth(identity);
      this.slots.set(uid, health);
      if (this.slots.size > 512) this.slots.delete(this.slots.keys().next().value!);
    }
    return { uid, health };
  }

  /** Only real requests enter half-open. With no alternative keep one bounded attempt. */
  *select(candidates: Candidate[]): Generator<Candidate> {
    const ready = candidates.filter(item => item.health.available);
    if (!ready.length && candidates.length) {
      const fallback = candidates.find(item => !item.health.probing);
      if (!fallback) throw new Error('模型恢复请求正在进行');
      ready.push(fallback);
    }
    for (const item of ready) {
      const slot = item.health;
      if (slot.probing || (ready.length > 1 && !slot.available)) continue;
      if (!slot.limited) {
        yield item;
        continue;
      }
      slot.probing = true;
      try { yield item; } finally { slot.probing = false; }
    }
  }
}
