import type { Database } from 'better-sqlite3';
import { normalizeProactiveConfig, type ProactiveConfig, type ScopeKey } from '../contracts.ts';

type ProactiveConfigRow = { config_json: string; updated_at: number };

export function createProactiveConfigStore(db: Database, defaults?: Partial<ProactiveConfig>, getTimezone?: () => string) {
  const defaultConfig = normalizeProactiveConfig(defaults);
  function read(scopeKey: ScopeKey): ProactiveConfigRow | undefined {
    return db.prepare('SELECT config_json, updated_at FROM proactive_config WHERE scope_key = ?')
      .get(scopeKey) as ProactiveConfigRow | undefined;
  }

  function parse(row: ProactiveConfigRow): ProactiveConfig {
    let value: unknown;
    try { value = JSON.parse(row.config_json); } catch { throw new Error('主动策略 JSON 无效'); }
    return normalizeProactiveConfig(value, defaultConfig);
  }

  const set = db.transaction((scopeKey: ScopeKey, config: ProactiveConfig, at = Date.now()): void => {
    const existing = read(scopeKey);
    if (existing) parse(existing);
    normalizeProactiveConfig(config, defaultConfig);
    db.prepare(
      `INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    ).run(scopeKey, JSON.stringify(config), at);
  }).immediate;

  const replace = db.transaction((scopeKey: ScopeKey, config: ProactiveConfig, expected: ProactiveConfigRow | undefined) => {
    const current = read(scopeKey);
    if (current?.config_json !== expected?.config_json || current?.updated_at !== expected?.updated_at) return false;
    set(scopeKey, config);
    return true;
  });

  return {
    get(scopeKey: ScopeKey) {
      const version = read(scopeKey);
      const stored = version ? parse(version) : null;
      const config = stored ?? defaultConfig;
      const timezone = config.timezone ?? getTimezone?.();
      const effective = timezone ? { ...config, timezone } : config;
      return { stored, effective, version };
    },
    // Only the input observer may use this projection when the stored clock is invalid.
    // It never supplies an active policy, grants permission to send, or rewrites the row.
    hushForFeedback(scopeKey: ScopeKey) {
      const row = read(scopeKey);
      if (!row) throw new Error('主动策略不存在');
      const value = JSON.parse(row.config_json) as Record<string, unknown>;
      return normalizeProactiveConfig({ hush: value.hush }, defaultConfig).hush;
    },
    defaultConfig,
    set,
    replace: replace.immediate,
  };
}
