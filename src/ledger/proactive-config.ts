import type { Database } from 'better-sqlite3';
import { normalizeProactiveConfig, type ProactiveConfig, type ScopeKey } from '../contracts.ts';

type ProactiveConfigRow = { config_json: string; updated_at: number };

export function createProactiveConfigStore(db: Database, defaults?: Partial<ProactiveConfig>, getTimezone?: () => string) {
  const defaultConfig = normalizeProactiveConfig(defaults);
  function read(scopeKey: ScopeKey): ProactiveConfigRow | undefined {
    return db.prepare('SELECT config_json, updated_at FROM proactive_config WHERE scope_key = ?')
      .get(scopeKey) as ProactiveConfigRow | undefined;
  }

  function set(scopeKey: ScopeKey, config: ProactiveConfig, at = Date.now()): void {
    db.prepare(
      `INSERT INTO proactive_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    ).run(scopeKey, JSON.stringify(config), at);
  }

  const replace = db.transaction((scopeKey: ScopeKey, config: ProactiveConfig, expected: ProactiveConfigRow | undefined) => {
    const current = read(scopeKey);
    if (current?.config_json !== expected?.config_json || current?.updated_at !== expected?.updated_at) return false;
    set(scopeKey, config);
    return true;
  });

  return {
    get(scopeKey: ScopeKey) {
      const version = read(scopeKey);
      let parsed: unknown;
      if (version) {
        try { parsed = JSON.parse(version.config_json); } catch { /* Invalid stored JSON uses the defaults. */ }
      }
      const stored = version ? normalizeProactiveConfig(parsed, defaultConfig) : null;
      const config = stored ?? defaultConfig;
      const timezone = config.timezone ?? getTimezone?.();
      const effective = timezone ? { ...config, timezone } : config;
      return { stored, effective, version };
    },
    defaultConfig,
    set,
    replace: replace.immediate,
  };
}
