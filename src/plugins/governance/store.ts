import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic, type GovernanceRule, type GovernanceWakeMode } from '../../contracts.ts';
import { WAKE_MODES, type Counters } from './policy.ts';

export interface GovernanceSnapshot {
  version: 1;
  rules: Record<string, GovernanceRule>;
  counters: Counters;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRule(value: unknown, key: string): value is GovernanceRule {
  if (!isObject(value) || !key.trim() || value.sessionId !== key || typeof value.enabled !== 'boolean'
    || (value.mode !== 'allow' && value.mode !== 'deny') || !WAKE_MODES.has(value.wakeMode as GovernanceWakeMode)) return false;
  const { modelOverride, variables, rateLimitPerMin, disabledPlugins, inheritPolicy } = value;
  return (rateLimitPerMin === undefined || (typeof rateLimitPerMin === 'number' && Number.isSafeInteger(rateLimitPerMin) && rateLimitPerMin >= 0))
    && (inheritPolicy === undefined || typeof inheritPolicy === 'boolean')
    && (disabledPlugins === undefined || (Array.isArray(disabledPlugins) && disabledPlugins.every((item) => typeof item === 'string')))
    && (modelOverride === undefined || (isObject(modelOverride) && typeof modelOverride.uid === 'string'
      && (modelOverride.params === undefined || isObject(modelOverride.params))))
    && (variables === undefined || (isObject(variables) && Object.values(variables).every((item) => typeof item === 'string')))
    && ['id', 'name', 'personaId', 'updatedAt'].every((field) => value[field] === undefined || typeof value[field] === 'string');
}

/** 核心治理数据：会话规则 + 陌生会话每日计数；单文件原子写。 */
export class GovernanceStore {
  readonly file: string;
  private data: GovernanceSnapshot;
  private hasSnapshot = false;
  private dirty = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'governance.json');
    this.data = this.load();
  }

  private load(): GovernanceSnapshot {
    const retired = path.join(path.dirname(this.file), 'plugin-data', 'ext-session-rules', 'rules.json');
    if (fs.lstatSync(retired, { throwIfNoEntry: false })) {
      throw new Error('不支持旧版 ext-session-rules/rules.json；拒绝在可能缺失限制的情况下加载治理策略');
    }
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !this.hasSnapshot) {
        return { version: 1, rules: {}, counters: {} };
      }
      throw new Error('Cannot read governance.json', { cause: error });
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isObject(raw) || Object.keys(raw).some(key => !['version', 'rules', 'counters'].includes(key))
        || raw.version !== 1 || !isObject(raw.rules) || !isObject(raw.counters)
        || !Object.entries(raw.rules).every(([key, value]) => isRule(value, key))
        || !Object.values(raw.counters).every((value) => isObject(value) && typeof value.day === 'string'
          && /^\d{4}-\d{2}-\d{2}$/.test(value.day) && typeof value.count === 'number' && Number.isSafeInteger(value.count)
          && value.count >= 0 && (value.notified === undefined || typeof value.notified === 'boolean'))) {
        throw new TypeError('Invalid governance snapshot');
      }
      this.hasSnapshot = true;
      return { version: 1, rules: raw.rules as Record<string, GovernanceRule>, counters: raw.counters as Counters };
    } catch (error) {
      throw new Error('Invalid governance.json', { cause: error });
    }
  }

  get rules(): Record<string, GovernanceRule> {
    return this.data.rules;
  }

  get counters(): Counters {
    return this.data.counters;
  }

  validateOnDisk(): void {
    this.load();
  }

  replaceRules(rules: Record<string, GovernanceRule>): void {
    this.validateOnDisk();
    // 持久化成功后才公开新规则，让调用者能看到写盘失败。
    const next = { ...this.data, rules };
    writeJsonAtomic(this.file, next);
    this.hasSnapshot = true;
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
      this.validateOnDisk();
      writeJsonAtomic(this.file, this.data);
      this.hasSnapshot = true;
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
