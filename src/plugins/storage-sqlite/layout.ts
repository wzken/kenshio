import type { Database } from 'better-sqlite3';
import type { DatabaseSync } from 'node:sqlite';

type Reader = Pick<Database | DatabaseSync, 'prepare'>;

export function hasTable(db: Reader, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name);
}

export function schemaState(db: Reader, owner: string, version: number, tables: readonly string[]): 'new' | 'current' {
  const marker = db.prepare('SELECT value FROM meta WHERE key=?').get(`schema_ver:${owner}`) as { value: string } | undefined;
  const present = tables.filter(table => hasTable(db, table)).length;
  if (!marker && !present) return 'new';
  if (marker?.value !== String(version) || present !== tables.length) {
    throw new Error(`Unsupported or incomplete schema for ${owner}; expected version ${version} and all ${tables.length} tables`);
  }
  return 'current';
}

export function assertColumns(db: Reader, table: string, names: string): void {
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[];
  const fields = new Set(rows.map(c => c.name));
  const required = names.split(' ');
  if (fields.size !== required.length || required.some(key => !fields.has(key))) throw new Error(`Invalid SQLite schema: ${table}`);
}

const usageColumns = 'model_uid session_id caller_id prompt_tokens cached_tokens completion_tokens latency_ms ttft_ms ttft_calls bot_id calls attempts failures attempt_ms timed_attempts first_ms first_samples';
const bundledLayouts: readonly [string, number, Record<string, string>][] = [
  ['ext-knowledge-base', 4, {
    kb_bases: 'id name scope_key visibility created_at description chunk_size chunk_overlap top_k bot_id persona_id',
    kb_docs: 'id base_id title source created_at content_hash revision updated_at',
    kb_chunks: 'id base_id doc_id scope_key visibility content vec_status created_at chunk_index page_number',
    fts_kb: 'content_seg',
  }],
  ['ext-observability', 7, {
    usage_metrics: `hour_bucket ${usageColumns}`, obs_recent_usage: `ts ${usageColumns}`,
    obs_trace_metrics: 'hour_bucket intercepted llm_traces', obs_traces: 'seq ts payload',
    obs_tool_stats: 'tool_name mount_count uncached_tokens', obs_error_metrics: 'hour_bucket errors total',
    obs_recent_requests: 'ts intercepted degraded',
  }],
  ['ext-cron', 2, {
    ext_cron_jobs: 'id name cron run_at next_run_at action payload tool_args_json target_platform target_session_id chat_type network model_json enabled created_at last_run_at last_minute_key creator_id creator_is_admin origin claiming updated_at workflow_json',
    ext_cron_runs: 'id job_id job_name ts ok detail', ext_cron_events: 'job_id fingerprint ts',
  }],
];

/** Pure read-only checks shared by startup and backup rehearsal. A ledger-only
 * snapshot can omit optional owners, never one half of a versioned layout. */
export function assertBundledStorage(db: Reader): void {
  const markers = hasTable(db, 'meta');
  if (markers) assertColumns(db, 'meta', 'key value');
  for (const [owner, version, columns] of bundledLayouts) {
    const tables = Object.keys(columns);
    if (!markers) {
      if (tables.some(table => hasTable(db, table))) throw new Error(`Missing version marker for ${owner}`);
    } else if (schemaState(db, owner, version, tables) === 'current') {
      for (const [table, names] of Object.entries(columns)) assertColumns(db, table, names);
    }
  }
  if (hasTable(db, 'ext_research_calls')) assertColumns(db, 'ext_research_calls', 'id ts tool service ok status query ms cost results error first_title first_url attempts');
}
