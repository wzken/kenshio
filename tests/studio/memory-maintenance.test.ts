import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, onTestFinished, vi } from 'vitest';
import { installDreamScheduler } from '../../src/ledger/dream-scheduler.ts';
import { AUDIT_DDL, AUDIT_TABLES } from '../../src/ledger/maintenance-audit-schema.ts';
import { advanceLedgerCursor, readLedgerCursor } from '../../src/ledger/maintenance-store.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { readRecallPolicy, updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import type { MaintenancePreview, MaintenanceReport } from '../../src/shared/memory-maintenance.ts';
import { memoryMaintenance } from '../../src/studio/memory-maintenance.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const path = '/api/cognitive/memory-maintenance';
const scopeKey = 'qq:private:234';
const other = 'qq-backup:private:234';
const now = Date.UTC(2027, 1, 5);
const target = { scopeKey, module: 'recall' };
const component = '../../web/src/views/cognitive/MemoryMaintenance.tsx';

function setup() {
  const db = openLedgerDb();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let mode: 'full' | 'off' | 'readonly' = 'full';
  const cognitive = createCognitiveLedger(db, () => mode);
  const opts = { db, cognitive };
  const get = (query: Record<string, string> = { scopeKey }) => memoryMaintenance(opts, { method: 'GET', path, query });
  const post = (body: Record<string, unknown>) => memoryMaintenance(opts, { method: 'POST', path, body });
  const preview = (input: Record<string, unknown> = target) => {
    const result = post({ ...input, action: 'preview' });
    expect(result.status).toBe(200);
    return (result.body as MaintenancePreview).ticket;
  };
  const reset = (ticket: string, input: Record<string, unknown> = target) => post({ action: 'reset', ticket, confirm: true, ...input });
  const receipts = () => db.prepare('SELECT * FROM memory_maintenance_audit').all();
  onTestFinished(() => { db.close(); clock.mockRestore(); });
  return { db, get, post, preview, reset, receipts, cognitive, clock, setMode: (next: typeof mode) => { mode = next; } };
}

it('performs explicit storage checks without scopes or error details and refuses arbitrary targets', () => {
  const { db, get, post, receipts } = setup();
  expect(AUDIT_TABLES).toEqual(['memory_maintenance_audit']);
  expect(AUDIT_DDL).toHaveLength(4);
  expect(get({})).toMatchObject({ status: 200, headers: { 'Cache-Control': 'no-store' }, body: { structure: true, rows: [], history: [] } });
  expect(post({ action: 'check' }).body).toMatchObject({ integrity: true, references: true, structure: true });
  expect(get({ scopeKey: 'persona:private:1' }).status).toBe(400);
  for (const payload of [{ scopeKey: 'global' }, { action: 'check', sql: 'SELECT 1' }, { path: '/tmp' }, { seq: 0 },
    { module: 'quality_samples' }, { module: 'memory_consents' }, { module: 'constructor' }, { module: 'care_used' },
    { personaId: 'secret' }, { module: 'retention', seq: '123' }]) {
    expect(post({ action: 'preview', ...target, ...payload }).status).toBe(400);
  }
  expect(receipts()).toHaveLength(0);
  db.exec('DROP TRIGGER trg_memory_maintenance_no_update');
  expect(get().body).toMatchObject({ structure: false, rows: [] });
  expect(post({ ...target, action: 'preview' }).status).toBe(409);
});

it('uses a fresh, two-minute, scope-bound preview and refuses read-only and replayed changes', () => {
  const { db, get, post, receipts, preview, reset, clock, setMode } = setup();
  updateRecallPolicy(db, scopeKey, 0, 'compact', null);
  updateRecallPolicy(db, other, 0, 'compact', null);
  const before = db.serialize();
  const wrong = preview();
  expect(reset(wrong, { ...target, scopeKey: other }).status).toBe(409);
  expect(reset(wrong).status).toBe(409);
  expect(reset(preview(), { ...target, confirm: false }).status).toBe(400);
  const expired = preview();
  clock.mockReturnValue(now + 120_000);
  expect(reset(expired).status).toBe(409);
  const frozen = preview();
  for (const mode of ['readonly','off'] as const) {
    setMode(mode);
    expect(post({ action: 'preview', ...target }).status).toBe(403);
    expect(reset(frozen).status).toBe(403);
    expect(post({ action: 'export', ...target }).status).toBe(200);
  }
  setMode('full');
  expect(db.serialize().equals(before)).toBe(true);
  const changed = preview();
  updateRecallPolicy(db, scopeKey, 1, 'lean', null);
  expect(reset(changed).status).toBe(409);
  const fresh = preview();
  expect(reset(fresh).status).toBe(200);
  expect(reset(fresh).status).toBe(409);
  expect(readRecallPolicy(db, scopeKey)).toMatchObject({ id: 'baseline', revision: 3, previous: null });
  expect(readRecallPolicy(db, other).id).toBe('compact');
  expect(receipts()).toHaveLength(1);
  expect((get().body as MaintenanceReport).history).toMatchObject([{ module: 'recall' }]);
  expect((get({ scopeKey: other }).body as MaintenanceReport).history).toEqual([]);
  expect(() => db.exec('DELETE FROM memory_maintenance_audit')).toThrow(/append-only/);
  expect(() => db.exec('UPDATE memory_maintenance_audit SET created_at=1')).toThrow(/append-only/);
});

it('isolates broken records, redacts raw values and rolls back the entire write if its receipt fails', () => {
  const { db, get, post, preview, reset } = setup();
  updateRecallPolicy(db, scopeKey, 0, 'compact', null);
  db.prepare('UPDATE memory_policies SET report_id=?').run('secret-canary');
  db.prepare("INSERT INTO portrait_policies VALUES (?,'',1,1,'[]','[]',1)").run(scopeKey);
  const report = get().body as MaintenanceReport;
  expect(report.rows.filter(r => r.state === 'invalid').map(r => r.module)).toEqual(['recall','portrait']);
  expect(JSON.stringify([report, post({ action: 'export', ...target }).body])).not.toContain('secret-canary');
  expect(post({ action: 'preview', scopeKey, module: 'portrait' }).status).toBe(409);
  const first = preview();
  db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON memory_maintenance_audit BEGIN SELECT RAISE(ABORT, 'secret-canary'); END");
  const rejected = reset(first);
  expect(rejected.status).toBe(503);
  expect(JSON.stringify(rejected)).not.toContain('secret-canary');
  expect(() => readRecallPolicy(db, scopeKey)).toThrow();
  db.exec('DROP TRIGGER fail_receipt');
  expect(reset(first).status).toBe(409);
  expect(reset(preview()).status).toBe(200);
  expect(readRecallPolicy(db, scopeKey).id).toBe('baseline');
});

it('resets only the invalid time zones with contact switched off; arbitrary corruption is not rewritten', () => {
  const { db, get, post, preview, reset } = setup();
  const raw = { enabled: true, allowedScopes: [scopeKey, other], timezone: 'UTC+8', quietHours: { start: '21:00', end: '09:00', timezone: 'Foo/Unknown' } };
  db.prepare('INSERT INTO proactive_config VALUES(?,?,?)').run(scopeKey, JSON.stringify(raw), now);
  const op = { scopeKey, module: 'timezone' };
  const bad = get().body as MaintenanceReport;
  expect(bad.rows.find(r => r.module === 'timezone')).toMatchObject({ state: 'invalid', impact: expect.stringContaining('关闭') });
  expect(JSON.stringify([bad, post({ ...op, action: 'export' })])).not.toMatch(/Foo\/Unknown|qq-backup|allowedScopes/);
  expect(reset(preview(op), op).status).toBe(200);
  const saved = db.prepare('SELECT config_json FROM proactive_config').pluck();
  expect(JSON.parse(String(saved.get()))).toEqual({ ...raw, enabled: false, timezone: 'UTC', quietHours: { ...raw.quietHours, timezone: 'UTC' } });
  for (const value of ['{bad', JSON.stringify({ ...raw, allowedScopes: '*' }), JSON.stringify({ ...raw, enabled: 'yes' })]) {
    db.prepare('UPDATE proactive_config SET config_json=?').run(value);
    expect(post({ ...op, action: 'preview' }).status).toBe(409);
    expect(saved.get()).toBe(value);
  }
});

it('binds retention resets to visible facts and rechecks restrictions at confirmation', () => {
  const { db, cognitive, get, post, preview, reset } = setup();
  const add = (content: string, key: typeof scopeKey | typeof other = scopeKey, personaId?: string) => {
    const item = cognitive.appendClaim({ scopeKey: key, visibility: 'private', content, subjectKey: content, personaId });
    db.prepare("INSERT INTO memory_retention VALUES(?,?,?,'boost',1,?)").run(item.seq, item.id, key, now);
    return { scopeKey, module: 'retention', seq: item.seq };
  };
  const allowed = add('我的工作');
  for (const op of [add('其他账号', other),add('隔离人格', scopeKey, 'p1')]) {
    expect(post({ ...op, action: 'export' }).status).toBe(404);
    expect(post({ ...op, action: 'preview' }).status).toBe(404);
  }
  const view = get().body as MaintenanceReport;
  expect(view.rows.filter(r => r.seq)).toHaveLength(1);
  expect(JSON.stringify(view)).not.toMatch(/我的工作|其他账号|隔离人格/);
  const first = preview(allowed);
  db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, now)).immediate();
  expect(reset(first, allowed).status).toBe(404);
  const remaining = add('露营');
  expect(reset(preview(remaining), remaining).status).toBe(200);
  expect(db.prepare("SELECT atom_seq,revision FROM memory_retention WHERE mode='auto'").all()).toEqual([{ atom_seq: remaining.seq, revision: 2 }]);
});

it('restarts only one shared manual scan position, not an active job, global scan or model', async () => {
  const { db, preview, reset } = setup();
  const unexpected = vi.fn((): never => { throw new Error('Maintenance cannot call a model'); });
  const llm = { chat: unexpected, resolveModelInfo: unexpected, judge: unexpected, embed: unexpected, embedProfile: unexpected, transcribe: unexpected };
  const scheduler = installDreamScheduler({ db, llm, scanMs: 10000, maintenanceMs: 10000, partitions: 1,
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn(), level: 'info' } });
  try {
    for (const scope of [scopeKey, other, undefined] as const) advanceLedgerCursor(db, 'reconciliation', scope, 0, 42, now);
    const op = { scopeKey, module: 'reconciliation' };
    expect(reset(preview(op), op).status).toBe(200);
    expect(readLedgerCursor(db, 'reconciliation', scopeKey)).toBe(0);
    expect(readLedgerCursor(db, 'reconciliation', other)).toBe(42);
    expect(readLedgerCursor(db, 'reconciliation')).toBe(42);
    expect(unexpected).not.toHaveBeenCalled();
    advanceLedgerCursor(db, 'reconciliation', scopeKey, 0, 77, now);
    const id = preview(op);
    scheduler.command({ action: 'run', confirm: 'shared', scopeKey, revision: scheduler.snapshot(scopeKey).revision });
    expect(reset(id, op).status).toBe(409);
  } finally { await scheduler.stop(); }
});

it('makes the global check available without a conversation and gates the backup link', async () => {
  const { MemoryMaintenance } = await import(component);
  const render = (onBackup?: () => void) => renderToStaticMarkup(createElement(MemoryMaintenance, { scopeKey: '', writable: false, onBackup }));
  expect(render()).toContain('检查整机完整性');
  expect(render()).not.toMatch(/预览重置|备份与恢复/);
  expect(render(vi.fn())).toContain('备份与恢复');
});
