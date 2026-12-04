import { describe, expect, it } from 'vitest';
import {
  applyPathMapping,
  mapDeliveryContentPaths,
  normalizePathMappings,
} from '../src/plugins/adapter-path-mapping.ts';
import {
  normalizePreAckEmoji,
  pickPreAckEmoji,
} from '../src/plugins/adapter-pre-ack.ts';
import * as onebotPlugin from '../src/plugins/adapter-onebot/index.ts';
import * as telegramPlugin from '../src/plugins/adapter-telegram/index.ts';

describe('adapter pathMapping', () => {
  it('uses the longest directory prefix and respects path segment boundaries', () => {
    const mappings = normalizePathMappings([
      { from: '/srv', to: '/host' },
      { from: '/srv/media/', to: '/host/data/' },
    ]);

    expect(mappings.map((item) => item.from)).toEqual(['/srv/media', '/srv']);
    expect(applyPathMapping('/srv/media/cat.png', mappings)).toBe('/host/data/cat.png');
    expect(applyPathMapping('/srv/other/cat.png', mappings)).toBe('/host/other/cat.png');
    expect(applyPathMapping('/srv/media', mappings)).toBe('/host/data');
    expect(applyPathMapping('/srv/media2/cat.png', mappings)).toBe('/host/media2/cat.png');
    expect(applyPathMapping('/srv2/media/cat.png', mappings)).toBe('/srv2/media/cat.png');
  });

  it('maps root/file URLs while leaving remote URLs, base64, traversal, and invalid rules untouched', () => {
    const mappings = normalizePathMappings([{ from: '/', to: '/mnt/root/' }]);

    expect(applyPathMapping('/app/a.png', mappings)).toBe('/mnt/root/app/a.png');
    expect(applyPathMapping('file:///app/a.png', mappings)).toBe('file:///mnt/root/app/a.png');
    expect(applyPathMapping('https://example.test/app/a.png', mappings))
      .toBe('https://example.test/app/a.png');
    expect(applyPathMapping('base64://AAAA', mappings)).toBe('base64://AAAA');
    expect(applyPathMapping('/app/../secret.png', mappings)).toBe('/app/../secret.png');
    expect(normalizePathMappings([
      { from: '/app/../secret', to: '/mnt/secret' },
      { from: '', to: '/mnt/empty' },
      { from: '/ok', to: '' },
    ])).toEqual([]);
  });

  it('maps every outbound media field without changing unrelated values', () => {
    const content = {
      text: 'done',
      images: ['/app/images/a.png'],
      videos: ['/app/videos/a.mp4'],
      records: ['/app/records/a.mp3'],
      files: [
        { name: 'a.txt', file: '/app/files/a.txt' },
        { name: 'b.txt', url: 'https://example.test/b.txt' },
      ],
      shares: [{ url: 'https://example.test/share', image: '/app/shares/a.png' }],
      forwardNodes: [{
        text: 'node',
        images: ['/app/forward/a.png'],
        videos: ['/app/forward/a.mp4'],
        records: ['/app/forward/a.mp3'],
        files: [{ file: '/app/forward/a.txt' }],
      }],
      deliverables: [{ path: '/app/out/result.md', title: 'result', kind: 'markdown' as const }],
      reviewImages: ['/app/review/a.png'],
    };

    const mapped = mapDeliveryContentPaths(content, normalizePathMappings([
      { from: '/app', to: '/host/data' },
    ]));

    expect(mapped).toEqual({
      text: 'done',
      images: ['/host/data/images/a.png'],
      videos: ['/host/data/videos/a.mp4'],
      records: ['/host/data/records/a.mp3'],
      files: [
        { name: 'a.txt', file: '/host/data/files/a.txt' },
        { name: 'b.txt', url: 'https://example.test/b.txt' },
      ],
      shares: [{ url: 'https://example.test/share', image: '/host/data/shares/a.png' }],
      forwardNodes: [{
        text: 'node',
        images: ['/host/data/forward/a.png'],
        videos: ['/host/data/forward/a.mp4'],
        records: ['/host/data/forward/a.mp3'],
        files: [{ file: '/host/data/forward/a.txt' }],
      }],
      deliverables: [{ path: '/host/data/out/result.md', title: 'result', kind: 'markdown' }],
      reviewImages: ['/host/data/review/a.png'],
    });
    expect(mapDeliveryContentPaths('plain text', normalizePathMappings([{ from: '/', to: '/x' }])))
      .toBe('plain text');
  });
});

describe('adapter preAckEmoji', () => {
  it('defaults to disabled, preserves provider defaults, and filters invalid emoji values', () => {
    expect(normalizePreAckEmoji(undefined, { emojis: ['✍️'] })).toEqual({
      enable: false,
      emojis: ['✍️'],
      keepOnComplete: false,
    });
    expect(normalizePreAckEmoji({
      enable: true,
      emojis: [1, ' ', null, '👍'],
      keepOnComplete: true,
    }, { emojis: [] })).toEqual({
      enable: true,
      emojis: ['1', '👍'],
      keepOnComplete: true,
    });
    expect(pickPreAckEmoji({
      enable: false,
      emojis: ['✍️'],
      keepOnComplete: false,
    })).toBeUndefined();
    expect(pickPreAckEmoji({
      enable: true,
      emojis: [],
      keepOnComplete: false,
    })).toBeUndefined();
    expect(pickPreAckEmoji({
      enable: true,
      emojis: ['✅'],
      keepOnComplete: false,
    })).toBe('✅');
  });

  it('exposes the AstrBot-aligned adapter defaults', () => {
    expect(onebotPlugin.schema.fields.preAckEmoji?.default).toEqual({
      enable: false,
      emojis: [],
    });
    expect(onebotPlugin.schema.fields.pathMapping?.default).toEqual([]);
    expect(telegramPlugin.schema.fields.preAckEmoji?.default).toEqual({
      enable: false,
      emojis: ['✍️'],
    });
    expect(telegramPlugin.schema.fields.pathMapping?.default).toEqual([]);
  });
});
