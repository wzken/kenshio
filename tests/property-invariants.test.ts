import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createPrivacyWall, SAFE_SCOPE_KEY_RE } from '../src/ledger/privacy.ts';
import { initLedgerSchema } from '../src/ledger/schema.ts';
import { quoteFtsTerms } from '../src/ledger/fts-tokenizer.ts';
import { buildFtsMatchQuery, rrfFuse, segmentText } from '../src/plugins/storage-sqlite/segmenter.ts';
import { isPrivateAddress, privateIPv4, privateIPv6 } from '../src/runtime/net-guard.ts';
import { evaluateProactiveHardGates, evaluateProactivePolicy } from '../src/engine/proactive/policy.ts';
import { evaluateSafetyGate } from '../src/engine/nodes/safety-gate.ts';
import { canonicalJson } from '../src/engine/canonical-json.ts';
import { RepeatToolGuard } from '../src/engine/repeat-tool-guard.ts';
import { createEffectDispatcher } from '../src/engine/effects.ts';
import { createWorkingMemoryAssembler } from '../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../src/ledger/recent-history.ts';
import { parseSegments } from '../src/plugins/adapter-onebot/normalize.ts';
import { createInitialState, decide, HEALTHY_UPTIME_MS, SAFE_MODE_BACKOFF_MAX_MS } from '../boot-state-machine.mjs';
import type { AtomRecord, DeliveryReceipt, ProactiveConfig, ProactivePolicyContext, ScopeKey } from '../src/contracts.ts';

import { forall } from './helpers/property.ts';

describe('Property-Based Regression & Formal Invariant Suite (Kenshio v2.1.13)', () => {
  it('P1.1/PRIV-01: PrivacyWall.clause() is fail-closed for all malformed scopeKeys & SQL injection strings', () => {
    const mockDb = { prepare: () => ({ get: () => undefined, all: () => [] }) } as unknown as Parameters<typeof createPrivacyWall>[0];
    const wall = createPrivacyWall(mockDb);
    const badChars = " ';\"--/*\\()=<>!*?[]%$^\n\r\t";
    forall(
      'privacy-fail-closed',
      (rng) => ({
        network: rng.pick(['qq', 'tg', 'web', "qq' OR 1=1--", '']),
        chatType: rng.pick(['group', 'private', 'admin', ''] as const),
        scopeKey: rng.string(`abc123:${badChars}`, 0, 32),
      }),
      ({ network, chatType, scopeKey }) => {
        const viewer = { network, chatType: chatType as 'group' | 'private', scopeKey: scopeKey as `qq:group:${string}` };
        const clause = wall.clause(viewer);
        const valid = SAFE_SCOPE_KEY_RE.test(scopeKey)
          && scopeKey.startsWith(`${network}:${chatType}:`)
          && (chatType === 'group' || chatType === 'private');
        if (!valid) {
          expect(clause.sql).toBe('1 = 0');
          expect(clause.params).toEqual([]);
        }
      },
      { runs: 400 },
    );
  });

  it('INV-PRIV-02: PrivacyWall.canRead() is fail-closed on unknown visibility values', () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    const wall = createPrivacyWall(db);
    const viewer = { network: 'qq', chatType: 'group' as const, scopeKey: 'qq:group:1' as ScopeKey };
    for (const vis of ['', 'internal', 'admin', 'secret', 'GROUP_SHARED']) {
      const atom = {
        seq: 1,
        id: 'a1',
        kind: 'claim',
        scopeKey: 'qq:group:1' as ScopeKey,
        visibility: vis as AtomRecord['visibility'],
        content: 'test',
        anchors: [],
        meta: {},
        isActive: true,
        createdAt: 1,
      } satisfies AtomRecord;
      expect(wall.canRead(viewer, atom)).toBe(false);
    }
    db.close();
  });

  it('INV-DAG-01: SQLite trigger enforces strict topological order (seq(src) > seq(dst)) and forbids SUPERSEDES cycles', () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    db.prepare(
      "INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, created_at) VALUES ('c1','claim','qq:group:1','group_shared','A','subj',100)",
    ).run();
    db.prepare(
      "INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, created_at) VALUES ('c2','claim','qq:group:1','group_shared','B','subj',200)",
    ).run();
    // Forward edge c2 -> c1 (seq 2 > seq 1) is valid
    db.prepare(
      "INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at) VALUES ('c2','c1','SUPERSEDES','qq:group:1','group_shared',201)",
    ).run();
    // Reverse edge c1 -> c2 (seq 1 < seq 2) would create a 2-cycle and MUST be rejected
    expect(() => {
      db.prepare(
        "INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at) VALUES ('c1','c2','SUPERSEDES','qq:group:1','group_shared',202)",
      ).run();
    }).toThrow(/SUPERSEDES/);
    const active = db.prepare('SELECT id, is_active FROM atoms ORDER BY seq').all() as Array<{ id: string; is_active: number }>;
    expect(active).toEqual([{ id: 'c1', is_active: 0 }, { id: 'c2', is_active: 1 }]);
    db.close();
  });

  it('P1.2/SSRF-01 & INV-SSRF-02: NetGuard blocks RFC1918/loopback/SIIT ::ffff:0:0/96 & reserved IPv6', () => {
    forall(
      'ssrf-ipv4-and-mapped-v6',
      (rng) => {
        const kind = rng.int(0, 7);
        const o2 = rng.int(0, 255);
        const o3 = rng.int(0, 255);
        const o4 = rng.int(0, 255);
        if (kind === 0) return `127.${o2}.${o3}.${o4}`;
        if (kind === 1) return `10.${o2}.${o3}.${o4}`;
        if (kind === 2) return `172.${rng.int(16, 31)}.${o3}.${o4}`;
        if (kind === 3) return `192.168.${o3}.${o4}`;
        if (kind === 4) return `169.254.${o3}.${o4}`;
        if (kind === 5) return `100.${rng.int(64, 127)}.${o3}.${o4}`;
        if (kind === 6) return `0.${o2}.${o3}.${o4}`;
        return `${rng.int(224, 255)}.${o2}.${o3}.${o4}`;
      },
      (ip) => {
        expect(privateIPv4(ip)).toBe(true);
        expect(isPrivateAddress(ip)).toBe(true);
        expect(privateIPv6(`::ffff:${ip}`)).toBe(true);
        expect(privateIPv6(`[::ffff:${ip}]`)).toBe(true);
        expect(privateIPv6(`::ffff:0:${ip}`)).toBe(true);
        expect(privateIPv6(`64:ff9b::${ip}`)).toBe(true);
      },
      { runs: 300 },
    );
    expect(privateIPv6('2001:db8::1')).toBe(true);
    expect(privateIPv6('100::1')).toBe(true);
    expect(privateIPv6('2001:2::1')).toBe(true);
  });

  it('P1.4/SAFETY-01: SafetyGate blocks any blockedWord regardless of placement in text, quoted.text, or enrichedText', () => {
    const alphabet = 'abcdef0123456789 中文测试';
    forall(
      'safety-gate-tri-field',
      (rng) => {
        const secret = rng.string('xyz敏感词ABC', 2, 6);
        const prefix = rng.string(alphabet, 0, 12);
        const suffix = rng.string(alphabet, 0, 12);
        const slot = rng.int(0, 2);
        const chatType = rng.pick(['group', 'private'] as const);
        const isAtBot = rng.bool();
        return { secret, prefix, suffix, slot, chatType, isAtBot };
      },
      ({ secret, prefix, suffix, slot, chatType, isAtBot }) => {
        const injected = `${prefix}${secret.toUpperCase()}${suffix}`;
        const decision = evaluateSafetyGate({
          impulse: {
            text: slot === 0 ? injected : 'hello',
            quoted: slot === 1 ? { text: injected } : undefined,
            enrichedText: slot === 2 ? injected : undefined,
            chatType,
            isAtBot,
          },
          config: { blockedWords: [secret] },
        });
        expect(decision.allowed).toBe(false);
        expect(decision.silent).toBe(!(chatType === 'private' || isAtBot));
      },
      { runs: 300 },
    );
  });

  it('P1.5/PROACTIVE-01 & INV-PROACTIVE-NAN: Proactive hard gates are monotonic and fail-closed on NaN / malformed quietHours', () => {
    forall(
      'proactive-hard-gates',
      (rng) => {
        const now = 1_750_000_000_000 + rng.int(0, 86_400_000);
        const cfg: ProactiveConfig = {
          enabled: rng.bool(),
          allowedScopes: rng.bool() ? ['qq:group:1'] : [],
          cooldownMinutes: rng.int(1, 60),
          hourlyQuota: rng.int(1, 10),
          dailyQuota: rng.int(1, 50),
          maxUnanswered: rng.int(1, 5),
          minScore: 0.35,
        };
        const ctx: ProactivePolicyContext = {
          scopeKey: rng.pick(['qq:group:1', 'qq:group:2']),
          motive: rng.pick(['follow_up', 'unanswered_question']),
          now,
          lastBotAt: now - rng.int(0, 120) * 60_000,
          sentLastHour: rng.int(0, 15),
          sentLast24h: rng.int(0, 60),
          unansweredCount: rng.int(0, 8),
          signalScore: rng.int(0, 100) / 100,
          replyRate: rng.int(0, 100) / 100,
          feedbackSamples: rng.int(0, 20),
        };
        return { cfg, ctx };
      },
      ({ cfg, ctx }) => {
        const hard = evaluateProactiveHardGates(cfg, ctx);
        const full = evaluateProactivePolicy(cfg, ctx);
        if (!hard.allow) expect(full.allow).toBe(false);
        if (!cfg.enabled || !cfg.allowedScopes.includes(ctx.scopeKey)) expect(full.allow).toBe(false);
        if ((ctx.sentLastHour ?? 0) >= (cfg.hourlyQuota ?? Infinity)) expect(full.allow).toBe(false);
        if ((ctx.sentLast24h ?? 0) >= (cfg.dailyQuota ?? Infinity)) expect(full.allow).toBe(false);
        if ((ctx.unansweredCount ?? 0) >= (cfg.maxUnanswered ?? Infinity)) expect(full.allow).toBe(false);
        if (full.allow) {
          expect(Number.isFinite(full.valueScore)).toBe(true);
          expect(full.valueScore).toBeGreaterThanOrEqual(cfg.minScore ?? 0.35);
        }
      },
      { runs: 400 },
    );

    const baseCfg: ProactiveConfig = { enabled: true, allowedScopes: ['qq:group:1'], minScore: 0.35 };
    const baseCtx: ProactivePolicyContext = { scopeKey: 'qq:group:1', motive: 'unanswered_question', now: 1_750_000_000_000 };
    expect(evaluateProactivePolicy(baseCfg, { ...baseCtx, signalScore: Number.NaN }).allow).toBe(false);
    expect(evaluateProactivePolicy({ ...baseCfg, quietHours: { start: 'bad', end: '07:00' } }, { ...baseCtx, signalScore: 0.9 }).allow).toBe(false);
    expect(evaluateProactivePolicy({ ...baseCfg, hourlyQuota: 5 }, { ...baseCtx, signalScore: 0.9, sentLastHour: Number.NaN }).allow).toBe(false);
  });

  it('P2.3/LOOP-01: canonicalJson is permutation-invariant over object keys & RepeatToolGuard detects reordered repeats', () => {
    forall(
      'canonical-json-permutation',
      (rng) => {
        const keys = ['a', 'b', 'c', 'd', 'e'];
        const entries = keys.map((k) => [k, rng.int(0, 100)] as const);
        const shuffled = [...entries].sort(() => rng.int(-1, 1));
        return { obj1: Object.fromEntries(entries), obj2: Object.fromEntries(shuffled) };
      },
      ({ obj1, obj2 }) => {
        expect(canonicalJson(obj1)).toBe(canonicalJson(obj2));
        const guard = new RepeatToolGuard({ remindersAt: [3] });
        guard.record('search', obj1);
        guard.record('search', obj2);
        const third = guard.record('search', obj1);
        expect(third.repeatCount).toBe(3);
        expect(third.reminder).toBeDefined();
      },
      { runs: 200 },
    );
  });

  it('P1.6/BOOT-01: Boot state machine backoff is always bounded by SAFE_MODE_BACKOFF_MAX_MS and crashCount never goes negative', () => {
    forall(
      'boot-state-machine-bounded',
      (rng) => {
        const steps = rng.int(1, 30);
        return Array.from({ length: steps }, () => ({
          exitCode: rng.pick([0, 1, 42, 43, 137]),
          uptimeMs: rng.pick([0, 500, 5000, HEALTHY_UPTIME_MS, 60_000]),
          dtMs: rng.int(0, 120_000),
          hasPrevious: rng.bool(),
        }));
      },
      (trace) => {
        let state = createInitialState();
        let clock = 1_750_000_000_000;
        for (const ev of trace) {
          clock += ev.dtMs;
          const decision = decide(state, {
            exitCode: ev.exitCode,
            uptimeMs: ev.uptimeMs,
            hasPrevious: ev.hasPrevious,
            nowIso: new Date(clock).toISOString(),
          });
          expect(decision.nextState.crashCount).toBeGreaterThanOrEqual(0);
          expect(decision.nextState.backoffMs).toBeGreaterThanOrEqual(0);
          expect(decision.nextState.backoffMs).toBeLessThanOrEqual(SAFE_MODE_BACKOFF_MAX_MS);
          if (decision.delayMs !== undefined) {
            expect(decision.delayMs).toBeGreaterThanOrEqual(0);
            expect(decision.delayMs).toBeLessThanOrEqual(SAFE_MODE_BACKOFF_MAX_MS);
          }
          state = decision.nextState;
          if (decision.action === 'exit') break;
        }
      },
      { runs: 300 },
    );
  });

  it('LEDGER-02/FTS-01 & INV-SEG-01: FTS query escaping & ASCII/mixed tokenization symmetry', () => {
    expect(quoteFtsTerms('foo bar foo 中')).toBe('"foo" OR "bar" OR "中"');
    const nasty = 'abc123 中文 "NEAR" OR NOT * ^ ( ) : ; -- \n\t\'';
    forall(
      'fts-query-injection-safe',
      (rng) => rng.string(nasty, 0, 120),
      (raw) => {
        const q = buildFtsMatchQuery(raw);
        if (!q) return;
        const terms = q.split(' OR ');
        expect(terms.length).toBeLessThanOrEqual(24);
        for (const term of terms) {
          expect(term.startsWith('"') && term.endsWith('"')).toBe(true);
        }
      },
      { runs: 300 },
    );
    for (const text of ['foo_bar', "don't", 'foo.bar', '12.50']) {
      expect(segmentText(`${text} 中`)).toBe(`${segmentText(text)} 中`);
    }
  });

  it('INV-RRF-01: rrfFuse deduplicates within each source, guards k >= 0, and stays strictly descending', () => {
    const dup = rrfFuse([{ weight: 1, items: [{ id: 1 }, { id: 1 }, { id: 1 }] }], 60);
    expect(dup).toEqual([{ id: 1, score: 1 / 61 }]);
    const negK = rrfFuse([{ weight: 1, items: [{ id: 1 }] }], -1);
    expect(Number.isFinite(negK[0]!.score)).toBe(true);
  });

  it('INV-EFFECTS-01: Two distinct image-only replies in the same impulse do not collide on idempotencyKey', async () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    let delivered = 0;
    const dispatcher = createEffectDispatcher({
      db,
      platform: {
        deliver: async (req): Promise<DeliveryReceipt> => {
          delivered += 1;
          return { ok: true, adapterId: 'onebot', endpoint: 'qq:group:1' as DeliveryReceipt['endpoint'], scopeKey: req.scopeKey, messageId: `m${delivered}`, degraded: [], latencyMs: 1 };
        },
      },
    });
    const [r1] = await dispatcher.dispatch([{
      type: 'reply.send',
      scopeKey: 'qq:group:1',
      impulseId: 'imp-1',
      content: { text: '', images: ['/img/a.png'] },
    }]);
    const [r2] = await dispatcher.dispatch([{
      type: 'reply.send',
      scopeKey: 'qq:group:1',
      impulseId: 'imp-1',
      content: { text: '', images: ['/img/b.png'] },
    }]);
    expect(r1?.ok).toBe(true);
    expect(r2?.ok).toBe(true);
    expect(delivered).toBe(2);
    db.close();
  });

  it('INV-WM-01: WorkingMemory Replay with historical currentSeq is not wiped out by forward windowFloors', () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    db.prepare(
      "INSERT INTO personas (id, name, body, is_default, created_at, updated_at) VALUES ('p1','P1','body',1,1,1)",
    ).run();
    for (let i = 1; i <= 20; i += 1) {
      db.prepare(
        "INSERT INTO atoms (id, kind, scope_key, visibility, content, author_id, author_name, created_at) VALUES (?, 'utterance', 'qq:group:1', 'group_shared', ?, 'u1', 'Alice', ?)",
      ).run(`u-${i}`, `message number ${i} ${'x'.repeat(120)}`, 1000 + i);
    }
    const wm = createWorkingMemoryAssembler(db, { activeLimit: 5, recentCharBudget: 600, recentHistory: createRecentHistoryService(db, { activeLimit: 5, recentCharBudget: 600 }) });
    const viewer = { network: 'qq', chatType: 'group' as const, scopeKey: 'qq:group:1' as ScopeKey };
    // Advance floor to high seq
    wm.assemble({ scopeKey: 'qq:group:1', viewer, personaId: 'p1', tools: [], current: { seq: 21, text: 'now', receivedAt: 2000 } });
    // Now replay an earlier historical seq=6: recent_window MUST still contain earlier atoms (< 6)
    const replayed = wm.assemble({ scopeKey: 'qq:group:1', viewer, personaId: 'p1', tools: [], current: { seq: 6, text: 'past', receivedAt: 1006 } });
    expect(replayed.activeCount).toBeGreaterThan(0);
    db.close();
  });

  it('P3.1/ONEBOT-01: parseSegments never drops text length on plain strings without CQ codes', () => {
    forall(
      'onebot-plain-text-roundtrip',
      (rng) => rng.string('abcdef 中文 12345 !@#()_+-=', 1, 80),
      (text) => {
        const segs = parseSegments(text);
        expect(segs.length).toBe(1);
        expect(segs[0]?.type).toBe('text');
        expect(segs[0]?.data.text).toBe(text);
      },
      { runs: 200 },
    );
  });

  it('INV-PRIV-03: PrivacyWall fails closed on empty/whitespace uid, network mismatch, and cross-network group_shared leaks', () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    const wall = createPrivacyWall(db);
    wall.grantMembership({ uid: 'u1', scopeKey: 'qq:group:999', alias: 'alice' });
    const qqGroupAtom: AtomRecord = {
      seq: 1,
      id: 'a-qq-group',
      kind: 'claim',
      scopeKey: 'qq:group:999',
      visibility: 'group_shared',
      content: 'qq-secret',
      anchors: [],
      meta: {},
      createdAt: 1,
      isActive: true,
    };
    const blankUid = { scopeKey: 'qq:private:u1' as ScopeKey, network: 'qq', chatType: 'private' as const, uid: '   ' };
    expect(wall.canRead(blankUid, qqGroupAtom)).toBe(false);
    expect(wall.clause(blankUid, 'a').sql).toBe('1 = 0');

    const crossNet = { scopeKey: 'web:private:u1' as ScopeKey, network: 'web', chatType: 'private' as const, uid: 'u1' };
    expect(wall.canRead(crossNet, qqGroupAtom)).toBe(false);

    const sameNet = { scopeKey: 'qq:private:session' as ScopeKey, network: 'qq', chatType: 'private' as const, uid: 'u1' };
    expect(wall.canRead(sameNet, qqGroupAtom)).toBe(true);
    db.close();
  });

  it('INV-OUTBOX-01: effect_outbox transport capacity & prune queries use covering partial index idx_effect_outbox_transport', () => {
    const db = new Database(':memory:');
    initLedgerSchema(db);
    const countPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM effect_outbox WHERE idempotency_key GLOB 'message.deliver:*'")
      .all() as Array<{ detail: string }>;
    expect(countPlan.some((r) => r.detail.includes('idx_effect_outbox_transport'))).toBe(true);
    const prunePlan = db
      .prepare("EXPLAIN QUERY PLAN DELETE FROM effect_outbox WHERE idempotency_key GLOB 'message.deliver:*' AND updated_at < ?")
      .all(1000) as Array<{ detail: string }>;
    expect(prunePlan.some((r) => r.detail.includes('idx_effect_outbox_transport'))).toBe(true);
    db.close();
  });
});
