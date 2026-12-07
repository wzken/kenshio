import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeJsonAtomic } from '../../runtime/system-settings.ts';

export interface TotpState {
  secret: string;
  pendingSecret?: string;
  enabled: boolean;
  recoveryHashes?: string[];
  lastUsedStep?: number;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_CODE_COUNT = 8;
const TOTP_STEP_MS = 30_000;

export function base32Encode(buffer: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(value >> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of input.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(output);
}

export function generateTotp(secret: string, nowMs = Date.now(), stepSec = 30): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / stepSec)));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary = ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) |
    (hmac[offset + 2]! << 8) | hmac[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotp(secret: string, code: string, nowMs = Date.now()): boolean {
  return matchingTotpStep(secret, code, nowMs) !== undefined;
}

function matchingTotpStep(secret: string, code: unknown, nowMs: number): number | undefined {
  if (typeof code !== 'string') return undefined;
  const cleaned = code.trim();
  if (!secret || !/^\d{6}$/.test(cleaned)) return undefined;
  const candidate = Buffer.from(cleaned);
  const currentStep = Math.floor(nowMs / TOTP_STEP_MS);
  for (const offset of [1, 0, -1]) {
    const step = currentStep + offset;
    if (step >= 0 && crypto.timingSafeEqual(
      Buffer.from(generateTotp(secret, step * TOTP_STEP_MS)), candidate,
    )) return step;
  }
  return undefined;
}

export function normalizeRecoveryCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase().replace(/-/g, '') : '';
}

export function hashRecoveryCode(raw: unknown): string {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(raw)).digest('hex');
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const total = Math.max(1, Math.min(32, Math.floor(count) || RECOVERY_CODE_COUNT));
  const codes: string[] = [];
  while (codes.length < total) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const pretty = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    if (!codes.includes(pretty)) codes.push(pretty);
  }
  return codes;
}

export function recoveryHashMatches(stored: string, candidate: string): boolean {
  try {
    const left = Buffer.from(stored, 'hex');
    const right = Buffer.from(candidate, 'hex');
    return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function validSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && /^[A-Z2-7]{2,}$/i.test(secret);
}

function validTotpState(value: unknown): value is TotpState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return typeof state.enabled === 'boolean' &&
    (validSecret(state.secret) || (!state.enabled && state.secret === '')) &&
    (state.pendingSecret === undefined || validSecret(state.pendingSecret)) &&
    (state.lastUsedStep === undefined ||
      (typeof state.lastUsedStep === 'number' && Number.isSafeInteger(state.lastUsedStep) && state.lastUsedStep >= 0)) &&
    (state.recoveryHashes === undefined ||
      (Array.isArray(state.recoveryHashes) && state.recoveryHashes.every((hash) => typeof hash === 'string' && /^[a-f\d]{64}$/i.test(hash))));
}

/** Shared persistent state. Corrupt or unavailable files are treated as an enabled, unusable lock. */
export class TotpStateStore {
  readonly filePath: string;
  private state: TotpState;
  private blocked: boolean;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = { secret: '', enabled: true };
    this.blocked = false;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!validTotpState(parsed)) throw new Error('invalid TOTP state');
      this.state = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.blocked = true;
        return;
      }
      try {
        this.persist({ secret: '', enabled: false });
      } catch {
        this.blocked = true;
      }
    }
  }

  get snapshot(): TotpState {
    return { ...this.state, ...(this.state.recoveryHashes ? { recoveryHashes: [...this.state.recoveryHashes] } : {}) };
  }

  get enabled(): boolean {
    return this.blocked || this.state.enabled;
  }

  get usable(): boolean {
    return !this.blocked;
  }

  verifyTotp(code: unknown, secret = this.state.secret): boolean {
    return !this.blocked && typeof code === 'string' && verifyTotp(secret, code);
  }

  verifyCodeOrConsumeRecovery(code: unknown, recoveryCode?: unknown): boolean {
    if (this.blocked || !this.state.enabled) return false;
    const step = matchingTotpStep(this.state.secret, code, Date.now());
    if (step !== undefined && step > (this.state.lastUsedStep ?? -1)) {
      return this.save({ ...this.state, lastUsedStep: step });
    }
    const recovery = normalizeRecoveryCode(recoveryCode);
    if (!/^[A-Z0-9]{8,16}$/.test(recovery)) return false;
    const candidate = hashRecoveryCode(recovery);
    const hashes = this.state.recoveryHashes ?? [];
    const index = hashes.findIndex((stored) => recoveryHashMatches(stored, candidate));
    if (index < 0) return false;
    return this.save({ ...this.state, recoveryHashes: hashes.filter((_, i) => i !== index) });
  }

  save(next: TotpState): boolean {
    if (this.blocked || !validTotpState(next)) return false;
    const lastUsedStep = this.state.lastUsedStep;
    const keepStep = next.secret === this.state.secret && lastUsedStep !== undefined &&
      lastUsedStep > (next.lastUsedStep ?? -1);
    try {
      this.persist(keepStep ? { ...next, lastUsedStep } : next);
      return true;
    } catch {
      return false;
    }
  }

  private persist(next: TotpState): void {
    writeJsonAtomic(this.filePath, next);
    this.state = { ...next, ...(next.recoveryHashes ? { recoveryHashes: [...next.recoveryHashes] } : {}) };
  }
}
