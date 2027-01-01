import { createHash } from 'node:crypto';
import type { ScopeKey } from '../contracts.ts';
import { careInspectors } from '../engine/proactive/care.ts';
import { dreamSchedulerFor } from '../ledger/dream-scheduler.ts';
import { readVectorIndexMarker } from '../ledger/indexes.ts';
import { memoryConsentSnapshot } from '../ledger/memory-consent.ts';
import { parseScopeKey } from '../ledger/privacy.ts';
import { createRecallService } from '../ledger/recall.ts';
import { initLedgerSchema, LEDGER_SCHEMA_VERSION, getLedgerMeta } from '../ledger/schema.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { openCompatDatabase } from '../plugins/storage-sqlite/sqlite-driver.ts';
import type { GuideMode, MemoryGuideProbe, MemoryGuideReport } from '../shared/memory-guide.ts';
import { error, viewerFor } from './routes.ts';
import type { CognitiveApiOptions, StudioApiRequest, StudioApiResponse } from './types.ts';

const switches = ['longTermEnabled', 'learningEnabled'];
const success = (body: unknown): StudioApiResponse => ({ status: 200, headers: { 'Cache-Control': 'no-store' }, body });
const invalid = () => error(400, '请核对体检范围、设置和确认信息。');

// Include the distinction between omitted defaults and explicit values in the compare-and-swap.
function savedSettings(options: CognitiveApiOptions) {
  const manager = options.guide?.manager;
  if (!manager) return;
  const fields = manager.getConfigFields('memory-system', switches);
  if (Object.keys(fields).some(key => !switches.includes(key) || typeof fields[key] !== 'boolean')) return;
  const mode: GuideMode = fields.longTermEnabled === false ? 'off' : fields.learningEnabled === false ? 'readonly' : 'full';
  const version = createHash('sha256').update(JSON.stringify(switches.map(key => fields[key]))).digest('hex');
  return { fields, mode, version };
}

function check<T>(read: () => T, unavailable: T): T {
  try { return read(); } catch { return unavailable; }
}

function inspect(options: CognitiveApiOptions, scopeKey?: ScopeKey): MemoryGuideReport {
  const { db, guide } = options;
  const cognitive = options.cognitive!;
  const active = cognitive.longTermMode;
  const saved = check(() => savedSettings(options), undefined);
  const scope = parseScopeKey(scopeKey);
  const now = Date.now();
  const configured = (role: 'chat' | 'distill') => check(() => !!guide?.llm?.resolveModelInfo(role).uid, false);
  const vectors = check<MemoryGuideReport['vectors']>(() => {
    const profile = guide?.llm?.embedProfile('text');
    if (!profile) return 'unconfigured';
    const index = readVectorIndexMarker(db);
    return index?.generation && !index.degraded && index.dimension === profile.hotDim
      && index.modelId === (profile.modelUid ?? '') ? 'ready' : 'unavailable';
  }, 'unavailable');
  return {
    scopeKey: scopeKey ?? null, active, saved: saved?.mode ?? null, version: saved?.version ?? null,
    storage: check(() => getLedgerMeta(db, 'schema_version') === String(LEDGER_SCHEMA_VERSION)
      && db.prepare<[], { n: number }>("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('atoms','links','fts_atoms','core_blocks')").get()?.n === 4, false),
    recall: active !== 'off' && !!options.recall,
    chat: configured('chat'), distill: configured('distill'), vectors,
    schedule: active === 'full' ? check(() => {
      const state = dreamSchedulerFor(db)?.snapshot();
      return state ? { paused: state.paused, remaining: state.budget.remaining, busy: state.busy, scanMs: state.scanMs } : null;
    }, null) : null,
    independent: scopeKey && scope ? check(() => {
      const people = cognitive.personas;
      const persona = people.personaForSession(scopeKey) ?? people.personaForSession(`bot:${scope.network}`)
        ?? people.getDefault() ?? people.get('kenshio') ?? people.list()[0];
      return persona?.memoryMode === 'persona';
    }, null) : null,
    restrictedTopics: scopeKey && scope?.chatType === 'private'
      ? check(() => memoryConsentSnapshot(db, scopeKey).topics.length, null) : null,
    care: scopeKey && scope?.chatType === 'private' ? check(() => {
      const view = careInspectors.get(db)?.(scopeKey, now);
      if (!view) return null;
      return {
        managed: view.managed, enabled: view.policy.enabled, proactive: view.proactive, allowed: view.allowed,
        followUp: view.followUp, pausedByUser: view.companionPaused, reason: view.reason,
        pending: view.awaitingConsent === null ? null : view.pending,
        awaitingConsent: view.awaitingConsent,
      };
    }, null) : null,
  };
}

/** Exercise a real insert, lexical retrieval and privacy filter in a separate, disposable database.
 * Never import a user's scope, settings, texts or embedding provider into this self-test. */
async function sampleProbe(): Promise<MemoryGuideProbe> {
  const { db } = openCompatDatabase(':memory:');
  try {
    initLedgerSchema(db);
    const ledger = createCognitiveLedger(db);
    const sample = '小栞喜欢桂花乌龙茶，喝茶不加糖。';
    const question = '桂花乌龙茶';
    const scopeKey = 'demo:private:alice';
    const fact = ledger.appendClaim({ scopeKey, visibility: 'private', subjectKey: 'tea', content: sample });
    db.pragma('query_only = ON');
    const recall = createRecallService(db);
    const lookup = (key: ScopeKey) => recall.recall({ scopeKey: key, viewer: viewerFor(key), text: question, automatic: { inboundAtomIds: [] } });
    const local = lookup(scopeKey);
    const other = lookup('demo:private:bob');
    return { sample, question, matched: local.hits.some(hit => hit.atomId === fact.id) && local.text.includes(sample),
      isolated: !other.hits.length && !other.text };
  } finally { db.close(); }
}

export async function memoryGuide(options: CognitiveApiOptions, request: StudioApiRequest): Promise<StudioApiResponse> {
  if (!options.cognitive) return error(503, '记忆服务未启动，请检查配置。');
  if (request.method === 'GET') {
    const { scopeKey } = request.query ?? {};
    const scope = parseScopeKey(scopeKey);
    if (Object.keys(request.query ?? {}).some(k => k !== 'scopeKey')
      || (scopeKey !== undefined && (!scope || scope.network === 'persona' || scopeKey.length > 512))) return invalid();
    return success(inspect(options, scopeKey as ScopeKey | undefined));
  }
  if (request.method !== 'POST' || Object.keys(request.query ?? {}).length || request.signal?.aborted) return invalid();
  const body = request.body ?? {};
  if (body.action === 'test' && Object.keys(body).length === 1) {
    try { return success(await sampleProbe()); }
    catch { return error(503, '本地示例测试失败，请检查数据库组件。'); }
  }
  const { choice, version } = body;
  if (body.action !== 'save' || body.confirm !== 'global' || Object.keys(body).length !== 4
    || (choice !== 'privacy' && choice !== 'assistant' && choice !== 'companion')
    || typeof version !== 'string' || !/^[a-f\d]{64}$/.test(version)) return invalid();
  const previous = check(() => savedSettings(options), undefined);
  const manager = options.guide?.manager;
  if (!manager || !previous) return error(503, '无法核对现有设置，请检查插件状态并刷新。');
  if (version !== previous.version) return error(409, '记忆设置已变化，请刷新后重新确认。');
  const enabled = choice !== 'privacy';
  const saved = enabled ? 'full' : 'off';
  // This is a global configuration change, never an exception to the active learning gate.
  // Both assistant presets use the same permissions. Companion only opens the consent checklist.
  if (saved !== previous.mode) {
    try {
      await manager.patchConfigFields('memory-system', { longTermEnabled: enabled, learningEnabled: enabled }, previous.fields);
    } catch {
      if (check(() => savedSettings(options)?.version, undefined) !== previous.version) return error(409, '请刷新核对已保存的模式。');
      return error(503, '未能确认设置已保存，请检查配置后再试。');
    }
  }
  return success({ saved, needsRestart: saved !== options.cognitive.longTermMode });
}
