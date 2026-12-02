import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic, type GovernanceRule } from '../../contracts.ts';
import type { Counters } from './policy.ts';

export interface GovernanceSnapshot {
  version: 1;
  rules: Record<string, GovernanceRule>;
  counters: Counters;
}

const EMPTY: GovernanceSnapshot = { version: 1, rules: {}, counters: {} };

/** 核心治理数据：会话规则 + 陌生会话每日计数；单文件原子写。 */
export class GovernanceStore {
  readonly file: string;
  private data: GovernanceSnapshot;
  private dirty = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'governance.json');
    this.data = this.load();
    if (Object.keys(this.data.rules).length === 0) {
      const legacy = this.loadLegacyRules(path.join(dataDir, 'plugin-data', 'ext-session-rules', 'rules.json'));
      if (legacy) {
        this.data.rules = legacy;
        this.dirty = true;
        this.flush();
      }
    }
  }

  /** 兼容旧 ext-session-rules 的 rules.json（数组或对象两种形态）。 */
  private loadLegacyRules(file: string): Record<string, GovernanceRule> | undefined {
    try {
      if (!fs.existsSync(file)) return undefined;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const entries = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' ? Object.values(raw as Record<string, unknown>) : [];
      const rules: Record<string, GovernanceRule> = {};
      for (const item of entries) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
        if (!sessionId) continue;
        rules[sessionId] = {
          ...(rec as unknown as GovernanceRule),
          sessionId,
          enabled: rec.enabled !== false,
          mode: rec.mode === 'deny' ? 'deny' : 'allow',
          wakeMode: typeof rec.wakeMode === 'string' ? rec.wakeMode as GovernanceRule['wakeMode'] : 'inherit',
          rateLimitPerMin: typeof rec.rateLimitPerMin === 'number' ? rec.rateLimitPerMin : undefined,
        };
      }
      return Object.keys(rules).length > 0 ? rules : undefined;
    } catch {
      return undefined;
    }
  }

  private load(): GovernanceSnapshot {
    try {
      if (!fs.existsSync(this.file)) return { ...EMPTY, rules: {}, counters: {} };
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<GovernanceSnapshot>;
      return {
        version: 1,
        rules: raw.rules && typeof raw.rules === 'object' ? raw.rules as Record<string, GovernanceRule> : {},
        counters: raw.counters && typeof raw.counters === 'object' ? raw.counters as Counters : {},
      };
    } catch {
      return { ...EMPTY, rules: {}, counters: {} };
    }
  }

  get rules(): Record<string, GovernanceRule> {
    return this.data.rules;
  }

  get counters(): Counters {
    return this.data.counters;
  }

  replaceRules(rules: Record<string, GovernanceRule>): void {
    this.data.rules = rules;
    // 规则是低频写操作；立即落盘，避免刚保存就崩溃丢配置。
    this.dirty = true;
    this.flush();
  }

  replaceCounters(counters: Counters): void {
    this.data.counters = counters;
    this.scheduleSave();
  }

  /** 2 秒防抖，避免每条群消息都写盘；unref 不阻止退出。 */
  private scheduleSave(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 2_000);
    this.timer.unref?.();
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      writeJsonAtomic(this.file, this.data);
    } catch {
      // 落盘失败保留内存状态；下次写入再试
      this.dirty = true;
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.flush();
  }
}
