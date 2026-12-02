export const DEFAULT_REPEAT_REMINDER_AT = [3, 5, 8] as const;

function normalizeForCanonicalJson(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const out = value.map((item) => normalizeForCanonicalJson(item, seen));
    seen.delete(value);
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = normalizeForCanonicalJson((value as Record<string, unknown>)[key], seen);
  }
  seen.delete(value);
  return out;
}

/** 深键排序的稳定 JSON：对象键顺序不影响同参判断。 */
export function canonicalJson(value: unknown): string {
  const normalized = normalizeForCanonicalJson(value, new Set());
  return JSON.stringify(normalized) ?? 'null';
}

export interface RepeatToolGuardOptions {
  remindersAt?: readonly number[];
  /** 轮询/等待类工具：同名同参重复是预期行为，不计入连续重复。 */
  pollingTools?: readonly string[];
  isPollingTool?: (name: string) => boolean;
}

export interface RepeatToolObservation {
  repeatCount: number;
  reminder?: string;
}

function repeatReminder(name: string, count: number): string {
  return `（提示：工具 ${name} 已连续第 ${count} 次以相同参数调用。如果结果没有变化，请换一种做法，或直接基于现有信息回答。）`;
}

export function softLandingReminder(maxToolTurns: number, turn: number): string | undefined {
  if (maxToolTurns < 4 || turn !== maxToolTurns - 1) return undefined;
  return '（提示：本轮工具调用已接近上限。请开始收尾，优先基于已有信息作答；如仍缺关键信息，只再调用一次最必要的工具。）';
}

export class RepeatToolGuard {
  private readonly remindersAt: ReadonlySet<number>;
  private readonly pollingTools: ReadonlySet<string>;
  private readonly isPollingTool?: (name: string) => boolean;
  private lastKey?: string;
  private repeatCount = 0;

  constructor(options: RepeatToolGuardOptions = {}) {
    this.remindersAt = new Set(options.remindersAt ?? DEFAULT_REPEAT_REMINDER_AT);
    this.pollingTools = new Set(options.pollingTools ?? []);
    this.isPollingTool = options.isPollingTool;
  }

  private isPolling(name: string): boolean {
    return this.pollingTools.has(name) || this.isPollingTool?.(name) === true;
  }

  record(name: string, args: unknown): RepeatToolObservation {
    if (this.isPolling(name)) return { repeatCount: 0 };

    const key = `${name}\u0000${canonicalJson(args)}`;
    if (key === this.lastKey) this.repeatCount += 1;
    else {
      this.lastKey = key;
      this.repeatCount = 1;
    }

    return {
      repeatCount: this.repeatCount,
      ...(this.remindersAt.has(this.repeatCount)
        ? { reminder: repeatReminder(name, this.repeatCount) }
        : {}),
    };
  }

  softLanding(maxToolTurns: number, turn: number): string | undefined {
    return softLandingReminder(maxToolTurns, turn);
  }
}
