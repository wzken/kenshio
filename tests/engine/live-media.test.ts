import { afterEach, describe, expect, it } from 'vitest';
import {
  atomRows,
  createFakeLlm,
  createLiveHarness,
  groupEvent,
  countRows,
  type LiveHarness,
} from './live-harness.ts';

/**
 * 活体闭环 4：入站媒体富化。
 * - 正常：media.put → registerEnricher('vision') → atoms.enriched_text + fts_atoms；
 * - 上游 500：主链照常落库并给出兜底回复，不崩、不写空转写。
 */
describe('LIVE 媒体富化', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function harness(options: Parameters<typeof createLiveHarness>[0]): Promise<LiveHarness> {
    const created = await createLiveHarness(options);
    cleanups.push(() => created.close());
    return created;
  }

  it('LIVE-04: 图片入站后落 media_assets，富化写回 atoms.enriched_text 并可被 FTS 召回', async () => {
    const h = await harness({
      visionEnricher: async () => ({ caption: '一只橘猫趴在键盘上', moodTags: ['可爱', '慵懒'] }),
    });
    await h.send(groupEvent({
      text: '看我的猫',
      messageId: 'm-media',
      images: [{ url: 'https://example.com/cat.png' }],
    }));

    const asset = h.db.prepare('SELECT sha256, role, visibility, scope_key, caption, enriched_text FROM media_assets').get() as {
      sha256: string; role: string; visibility: string; scope_key: string; caption: string | null; enriched_text: string | null;
    };
    expect(asset.role).toBe('ephemeral');
    expect(asset.visibility).toBe('group_shared');
    expect(asset.scope_key).toBe('qq:group:100');
    expect(asset.caption).toContain('橘猫');

    const utterance = atomRows(h.db, 'qq:group:100')[0]!;
    const atom = h.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(utterance.id) as { enriched_text: string | null };
    expect(atom.enriched_text).toContain('橘猫');
    // FTS 必须同时收录富化文本，否则"有富化、搜不到"
    const fts = h.db.prepare('SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = (SELECT seq FROM atoms WHERE id = ?)').get(utterance.id) as { c: number };
    expect(Number(fts.c)).toBe(1);
    const recall = h.ctx.get('recall');
    if (!recall) throw new Error('recall missing');
    const hits = recall.recall({
      scopeKey: 'qq:group:100',
      viewer: { scopeKey: 'qq:group:100', network: 'qq', chatType: 'group' },
      text: '橘猫',
    });
    expect(hits.hits.map((hit) => hit.atomId)).toContain(utterance.id);
  });

  it('LIVE-04b: 上游 LLM 500 时主链仍落库并回复兜底文案，富化失败不写空文本', async () => {
    const h = await harness({
      visionEnricher: async () => { throw new Error('vision upstream 500'); },
    });
    h.llm.controller.failChat = true;
    const replies: unknown[] = [];
    await h.send(groupEvent({
      text: '还是看猫',
      messageId: 'm-media-fail',
      images: [{ url: 'https://example.com/cat2.png' }],
      reply: async (content) => { replies.push(content); },
    }));

    // 入站原子仍在，回复走系统提示（不写 reply 原子），主链没有任何异常逃逸
    expect(atomRows(h.db, 'qq:group:100')).toHaveLength(1);
    expect(countRows(h.db, 'media_assets')).toBe(1);
    const atom = h.db.prepare('SELECT enriched_text FROM atoms').get() as { enriched_text: string | null };
    expect(atom.enriched_text).toBeNull();
    const trace = h.db.prepare('SELECT outcome, error FROM turn_traces').get() as { outcome: string; error: string | null };
    expect(trace.outcome).toBe('failed');
    expect(String(trace.error)).toContain('upstream 500');
    expect(h.delivered.at(-1)?.content).toMatchObject({ text: expect.stringContaining('模型') });
  });

  it('LIVE-04c: 语音入站经 real ASR enricher 写回 atoms.enriched_text、fts_atoms，并可按语音内容召回', async () => {
    const h = await harness({});
    await h.send(groupEvent({
      text: '听一下这条语音',
      messageId: 'm-voice-ok',
      audios: [{ url: 'https://example.com/voice.wav' }],
    }));

    expect(h.llm.transcribeCalls).toHaveLength(1);
    expect(h.llm.transcribeCalls[0]?.mimeType).toBe('audio/wav');

    const asset = h.db.prepare(
      'SELECT kind, role, visibility, scope_key, transcript, enriched_text FROM media_assets',
    ).get() as {
      kind: string;
      role: string;
      visibility: string;
      scope_key: string;
      transcript: string | null;
      enriched_text: string | null;
    };
    expect(asset.kind).toBe('audio');
    expect(asset.role).toBe('ephemeral');
    expect(asset.visibility).toBe('group_shared');
    expect(asset.scope_key).toBe('qq:group:100');
    expect(asset.transcript).toBe('明天下午三点开会');
    expect(asset.enriched_text).toContain('[语音转写] 明天下午三点开会');

    const utterance = atomRows(h.db, 'qq:group:100')[0]!;
    const atom = h.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(utterance.id) as {
      enriched_text: string | null;
    };
    expect(atom.enriched_text).toContain('[语音转写] 明天下午三点开会');
    const fts = h.db.prepare(
      'SELECT COUNT(*) AS c FROM fts_atoms WHERE rowid = (SELECT seq FROM atoms WHERE id = ?)',
    ).get(utterance.id) as { c: number };
    expect(Number(fts.c)).toBe(1);

    const recall = h.ctx.get('recall');
    if (!recall) throw new Error('recall missing');
    const hits = recall.recall({
      scopeKey: 'qq:group:100',
      viewer: { scopeKey: 'qq:group:100', network: 'qq', chatType: 'group' },
      text: '开会',
    });
    expect(hits.hits.map((hit) => hit.atomId)).toContain(utterance.id);

    const trace = h.db.prepare('SELECT outcome FROM turn_traces').get() as { outcome: string };
    expect(trace.outcome).toBe('committed');
  });

  it('LIVE-04d: ASR 未配置时只降级，不阻断入站落库/回复，也不写空转写', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const llm = createFakeLlm({ asrUnconfigured: true });
      const h = await harness({ llm });
      await h.send(groupEvent({
        text: '语音但没配 ASR',
        messageId: 'm-voice-no-asr',
        audios: [{ url: 'https://example.com/voice.wav' }],
      }));

      expect(h.llm.transcribeCalls).toHaveLength(1);
      const utterance = atomRows(h.db, 'qq:group:100').find((row) => row.content.includes('语音但没配 ASR'))!;
      expect(utterance).toBeTruthy();
      const asset = h.db.prepare('SELECT transcript, enriched_text FROM media_assets').get() as {
        transcript: string | null;
        enriched_text: string | null;
      };
      expect(asset.transcript).toBeNull();
      expect(asset.enriched_text).toBeNull();
      const atom = h.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(utterance.id) as {
        enriched_text: string | null;
      };
      expect(atom.enriched_text).toBeNull();
      expect(h.delivered.at(-1)?.content).toMatchObject({ text: '收到啦' });
      const trace = h.db.prepare('SELECT outcome FROM turn_traces').get() as { outcome: string };
      expect(trace.outcome).toBe('committed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('LIVE-04e: ASR 上游 500 时保持 enriched_text NULL，入站照常落库与回复', async () => {
    const llm = createFakeLlm({ failTranscribe: true });
    const h = await harness({ llm });
    await h.send(groupEvent({
      text: '语音上游失败',
      messageId: 'm-voice-500',
      audios: [{ url: 'https://example.com/voice.wav' }],
    }));

    expect(h.llm.transcribeCalls).toHaveLength(1);
    const utterance = atomRows(h.db, 'qq:group:100').find((row) => row.content.includes('语音上游失败'))!;
    expect(utterance).toBeTruthy();
    const asset = h.db.prepare('SELECT transcript, enriched_text FROM media_assets').get() as {
      transcript: string | null;
      enriched_text: string | null;
    };
    expect(asset.transcript).toBeNull();
    expect(asset.enriched_text).toBeNull();
    const atom = h.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(utterance.id) as {
      enriched_text: string | null;
    };
    expect(atom.enriched_text).toBeNull();
    expect(h.delivered.at(-1)?.content).toMatchObject({ text: '收到啦' });
    const trace = h.db.prepare('SELECT outcome FROM turn_traces').get() as { outcome: string };
    expect(trace.outcome).toBe('committed');
  });

  it('LIVE-04g: ASR 返回空转写时绝不回写空串，enriched_text 保持 NULL', async () => {
    const llm = createFakeLlm({ transcriptReply: '   ' });
    const h = await harness({ llm });
    await h.send(groupEvent({
      text: '空转写语音',
      messageId: 'm-voice-empty',
      audios: [{ url: 'https://example.com/voice.wav' }],
    }));

    expect(h.llm.transcribeCalls).toHaveLength(1);
    const utterance = atomRows(h.db, 'qq:group:100').find((row) => row.content.includes('空转写语音'))!;
    expect(utterance).toBeTruthy();
    const asset = h.db.prepare('SELECT transcript, enriched_text FROM media_assets').get() as {
      transcript: string | null;
      enriched_text: string | null;
    };
    expect(asset.transcript).toBeNull();
    expect(asset.enriched_text).toBeNull();
    const atom = h.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(utterance.id) as {
      enriched_text: string | null;
    };
    expect(atom.enriched_text).toBeNull();
    expect(h.delivered.at(-1)?.content).toMatchObject({ text: '收到啦' });
  });

  it('LIVE-04f: 畸形音频 / SILK 编码跳过转写但保留入站；不产生 media 行或 enriched_text', async () => {
    const malformedFetch: typeof fetch = async () =>
      new Response(Uint8Array.from([1, 2, 3, 4, 5]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    const bad = await harness({ fetchImpl: malformedFetch });
    await bad.send(groupEvent({
      text: '畸形语音',
      messageId: 'm-voice-bad',
      audios: [{ url: 'https://example.com/bad.wav' }],
    }));
    expect(bad.llm.transcribeCalls).toHaveLength(0);
    const badUtterance = atomRows(bad.db, 'qq:group:100').find((row) => row.content.includes('畸形语音'))!;
    expect(badUtterance).toBeTruthy();
    expect(countRows(bad.db, 'media_assets')).toBe(0);
    const badAtom = bad.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(badUtterance.id) as {
      enriched_text: string | null;
    };
    expect(badAtom.enriched_text).toBeNull();
    expect(bad.delivered.at(-1)?.content).toMatchObject({ text: '收到啦' });

    const silk = await harness({});
    await silk.send(groupEvent({
      text: 'SILK 语音',
      messageId: 'm-voice-silk',
      audios: [{ url: 'https://example.com/voice.silk' }],
    }));
    expect(silk.llm.transcribeCalls).toHaveLength(0);
    const silkUtterance = atomRows(silk.db, 'qq:group:100').find((row) => row.content.includes('SILK 语音'))!;
    expect(silkUtterance).toBeTruthy();
    const silkAsset = silk.db.prepare('SELECT transcript, enriched_text FROM media_assets').get() as {
      transcript: string | null;
      enriched_text: string | null;
    };
    expect(silkAsset.transcript).toBeNull();
    expect(silkAsset.enriched_text).toBeNull();
    const silkAtom = silk.db.prepare('SELECT enriched_text FROM atoms WHERE id = ?').get(silkUtterance.id) as {
      enriched_text: string | null;
    };
    expect(silkAtom.enriched_text).toBeNull();
    expect(silk.delivered.at(-1)?.content).toMatchObject({ text: '收到啦' });
  });
});
