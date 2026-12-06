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
    // 持久化成功后才公开新规则，让调用者能看到写盘失败。
    const next = { ...this.data, rules };
    writeJsonAtomic(this.file, next);
    this.data = next;
    this.dirty = false;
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
