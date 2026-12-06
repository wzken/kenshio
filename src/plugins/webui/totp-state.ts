import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../../runtime/system-settings.ts';

export interface TotpState {
  secret: string;
  pendingSecret?: string;
  enabled: boolean;
  recoveryHashes?: string[];
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_CODE_COUNT = 8;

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
  const cleaned = String(code ?? '').trim();
  if (!secret || !/^\d{6}$/.test(cleaned)) return false;
  return [-1, 0, 1].some((window) => crypto.timingSafeEqual(
    Buffer.from(generateTotp(secret, nowMs + window * 30_000)), Buffer.from(cleaned),
  ));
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

function validTotpState(value: unknown): value is TotpState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return typeof state.secret === 'string' && typeof state.enabled === 'boolean' &&
    (state.pendingSecret === undefined || typeof state.pendingSecret === 'string') &&
    (state.recoveryHashes === undefined ||
      (Array.isArray(state.recoveryHashes) && state.recoveryHashes.every((hash) => typeof hash === 'string' && /^[a-f\d]{64}$/i.test(hash))));
}

/** Shared persistent state. Corrupt or unavailable files are treated as an enabled, unusable lock. */
export class TotpStateStore {
  readonly filePath: string;
  private state: TotpState;
  private blocked: boolean;

  constructor(filePath: string, initialEnabled = false) {
    this.filePath = filePath;
    this.state = { secret: '', enabled: true };
    this.blocked = false;
    if (fs.existsSync(filePath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!validTotpState(parsed)) throw new Error('invalid TOTP state');
        this.state = { ...parsed };
      } catch {
        this.blocked = true;
      }
    } else {
      this.state = { secret: '', enabled: initialEnabled };
      this.persist();
    }
  }

  get snapshot(): TotpState {
    return { ...this.state, ...(this.state.recoveryHashes ? { recoveryHashes: [...this.state.recoveryHashes] } : {}) };
  }

  get enabled(): boolean {
    return this.blocked || Boolean(this.state.enabled && this.state.secret);
  }

  get usable(): boolean {
    return !this.blocked;
  }

  verifyTotp(code: unknown, secret = this.state.secret): boolean {
    return !this.blocked && typeof code === 'string' && verifyTotp(secret, code);
  }

  verifyCodeOrConsumeRecovery(code: unknown, recoveryCode?: unknown): boolean {
    if (this.blocked) return false;
    const normalizedCode = String(code ?? '').trim();
    if (this.enabled && this.verifyTotp(normalizedCode)) return true;
    const recovery = normalizeRecoveryCode(recoveryCode);
    if (!/^[A-Z0-9]{8,16}$/.test(recovery)) return false;
    const candidate = hashRecoveryCode(recovery);
    const hashes = this.state.recoveryHashes ?? [];
    const index = hashes.findIndex((stored) => recoveryHashMatches(stored, candidate));
    if (index < 0) return false;
    const previous = this.state;
    this.state = { ...previous, recoveryHashes: hashes.filter((_, i) => i !== index) };
    try {
      this.persist();
      return true;
    } catch {
      this.state = previous;
      return false;
    }
  }

  save(next: TotpState): boolean {
    if (this.blocked || !validTotpState(next)) return false;
    const previous = this.state;
    this.state = { ...next };
    try {
      this.persist();
      return true;
    } catch {
      this.state = previous;
      return false;
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeJsonAtomic(this.filePath, this.state);
  }
}
