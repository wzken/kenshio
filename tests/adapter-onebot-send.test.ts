import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOneBotFileUploadRequests, buildOneBotSendPlan, buildOneBotSendRequest, isControlledMediaPath } from '../src/plugins/adapter-onebot/send.ts';
import { applyReplyQuotePolicy } from '../src/plugins/adapter-onebot/index.ts';
import { forall } from './helpers/property.ts';

describe('OneBot send: segmented replies', () => {
  it('preserves visible segments, delays and the leading quote when inserting blank bubbles', () => {
    forall('blank outbound segments are inert', (rng) => ({
      sessionId: `${rng.pick(['group', 'private'])}:${rng.int(1, 1000)}`,
      bubbles: Array.from({ length: rng.int(1, 8) }, (_, index) => ({
        text: `${index}-${rng.string('abc文本🙂', 1, 8)}`,
        delay: rng.int(0, 5000),
        blanksBefore: rng.int(0, 3),
        whiteSpace: rng.pick([' ', '\t', '\r\n', '\u3000']),
      })),
    }), ({ sessionId, bubbles }) => {
      const inputs = bubbles.flatMap(({ text, delay, blanksBefore, whiteSpace }) => [
        ...Array.from({ length: blanksBefore }, () => ({ text: whiteSpace, delay: -1 })),
        { text: `${whiteSpace}${text}${whiteSpace}`, delay },
      ]);
      const plan = (images?: string[]) => buildOneBotSendPlan({
        sessionId,
        content: {
          quote: 'original', images,
          segments: inputs.map(({ text }) => text),
          segmentDelaysMs: inputs.map(({ delay }) => delay),
        },
      });
      const quote = { type: 'reply', data: { id: 'original' } };
      const textSegment = (text: string) => ({ type: 'text', data: { text } });
      const segmented = plan();
      expect(segmented.delaysMs).toEqual(bubbles.map(({ delay }, index) => index === 0 ? 0 : delay));
      expect(segmented.requests.map(({ params }) => params.message)).toEqual(
        bubbles.map(({ text }, index) => index === 0 ? [quote, textSegment(text)] : [textSegment(text)]),
      );

      const image = 'https://cdn.example.com/photo.png';
      const merged = plan([image]);
      expect(merged.delaysMs).toEqual([0]);
      expect(merged.requests.map(({ params }) => params.message)).toEqual([[
        quote, textSegment(bubbles.map(({ text }) => text).join('\n')),
        { type: 'image', data: { file: image } },
      ]]);
    });
  });

  it('keeps a single nonblank segment and merges segment-only text alongside media', () => {
    const single = buildOneBotSendRequest({
      sessionId: 'group:123', content: { segments: ['', ' only '] },
    });
    expect(single.params.message).toEqual([{ type: 'text', data: { text: 'only' } }]);

    const withImage = buildOneBotSendRequest({
      sessionId: 'group:123',
      content: { segments: ['first', 'second'], images: ['https://cdn.example.com/photo.png'] },
    });
    expect(withImage.params.message).toEqual([
      { type: 'text', data: { text: 'first\nsecond' } },
      { type: 'image', data: { file: 'https://cdn.example.com/photo.png' } },
    ]);
  });

  it('keeps a later segment paired with its original delay after skipping blanks', () => {
    const plan = buildOneBotSendPlan({
      sessionId: 'group:123',
      content: { segments: ['first', ' ', 'third'], segmentDelaysMs: [0, 100, 300] },
    });
    expect(plan.requests).toHaveLength(2);
    expect(plan.delaysMs).toEqual([0, 300]);
  });
});

describe('OneBot send: media segments', () => {
  it('encodes images and videos as image/video segments with file urls', () => {
    const req = buildOneBotSendRequest({
      sessionId: 'group:123',
      // 用一条保证不存在的绝对路径：存在的小文件现在会被内联成 `base64://`。
      content: { text: '看这里', images: ['https://a/1.png', '/kenshio-nonexistent/2.png'], videos: ['https://a/3.mp4'] },
    });
    expect(req.action).toBe('send_group_msg');
    const segments = (req.params.message as Array<{ type: string; data: Record<string, unknown> }>);
    expect(segments.map((s) => s.type)).toEqual(['text', 'image', 'image', 'video']);
    expect(segments[3].data.file).toBe('https://a/3.mp4');
    expect(segments[2].data.file).toBe('file:///kenshio-nonexistent/2.png');
  });

  it('keeps video segments inside merge-forward nodes', () => {
    const req = buildOneBotSendRequest({
      sessionId: 'group:123',
      content: { text: '结果', videos: ['https://a/out.mp4'] },
    });
    const segments = (req.params.message as Array<{ type: string; data: Record<string, unknown> }>);
    expect(segments.some((s) => s.type === 'video')).toBe(true);
  });

  it('treats a video-only reply as a real payload (not empty)', () => {
    const req = buildOneBotSendRequest({ sessionId: 'private:9', content: { videos: ['https://a/x.mp4'] } });
    expect(req.action).toBe('send_private_msg');
    const segments = (req.params.message as Array<{ type: string }>);
    expect(segments).toEqual([{ type: 'video', data: { file: 'https://a/x.mp4' } }]);
  });
});

describe('OneBot send: 文件上传（upload_group_file / upload_private_file）', () => {
  it('顶层 files 不再混进消息段，而是生成独立上传动作', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-upload-'));
    try {
      const workspaceDir = path.join(root, 'data', 'workspaces', 'abcd');
      fs.mkdirSync(workspaceDir, { recursive: true });
      const target = path.join(workspaceDir, 'report.md');
      fs.writeFileSync(target, 'report', 'utf8');
      const mediaRoots = [path.join(root, 'data', 'workspaces')];

      const req = buildOneBotSendRequest({
        sessionId: 'group:123',
        content: { text: '文件给你', files: [{ file: target, name: 'report.md' }] },
        mediaRoots,
      });
      expect(req.action).toBe('send_group_msg');
      const segments = req.params.message as Array<{ type: string }>;
      expect(segments.map((segment) => segment.type)).toEqual(['text']);

      const uploads = buildOneBotFileUploadRequests({
        sessionId: 'group:123',
        files: [{ file: target, name: 'report.md' }],
        mediaRoots,
      });
      expect(uploads).toHaveLength(1);
      expect(uploads[0]!.action).toBe('upload_group_file');
      expect(uploads[0]!.params).toMatchObject({ group_id: 123, name: 'report.md' });
      expect(String(uploads[0]!.params.file)).toMatch(/^base64:\/\//);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('私聊使用 upload_private_file；远程 URL 原样透传', () => {
    const uploads = buildOneBotFileUploadRequests({
      sessionId: 'private:9',
      files: [{ url: 'https://cdn.example.com/a.pdf', name: 'a.pdf' }],
    });
    expect(uploads).toEqual([
      { action: 'upload_private_file', params: { user_id: 9, file: 'https://cdn.example.com/a.pdf', name: 'a.pdf' } },
    ]);
  });

  it('受控工作区内的小文件内联为 base64://，受限根之外直接拒绝', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-upload-'));
    try {
      const workspaceDir = path.join(root, 'data', 'workspaces', 'abcd');
      fs.mkdirSync(workspaceDir, { recursive: true });
      const target = path.join(workspaceDir, 'todo.md');
      fs.writeFileSync(target, '# 待办', 'utf8');
      const mediaRoots = [path.join(root, 'data', 'workspaces')];

      const inline = buildOneBotFileUploadRequests({
        sessionId: 'group:1',
        files: [{ file: target, name: 'todo.md' }],
        mediaRoots,
      });
      expect(inline[0]!.params.file).toMatch(/^base64:\/\//);

      const outsideFile = path.join(root, 'outside.txt');
      fs.writeFileSync(outsideFile, 'secret', 'utf8');
      const rejected = buildOneBotFileUploadRequests({
        sessionId: 'group:1',
        files: [{ file: outsideFile, name: 'outside.txt' }],
        mediaRoots,
      });
      expect(rejected).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('合并转发节点内仍保留 file 段（转发不支持上传动作）', () => {
    const req = buildOneBotSendRequest({
      sessionId: 'group:1',
      content: {
        forwardNodes: [{ name: 'K', text: '附件', files: [{ file: '/x/y.md', name: 'y.md' }] }],
      },
    });
    expect(req.action).toBe('send_group_forward_msg');
    const nodes = req.params.messages as Array<{ data: { content: Array<{ type: string }> } }>;
    expect(nodes[0]!.data.content.some((segment) => segment.type === 'file')).toBe(true);
  });
});

describe('OneBot send: quote policy (AstrBot reply_with_quote)', () => {
  it('defaults to no quote and keeps explicit quote overrides', () => {
    expect(applyReplyQuotePolicy('你好', false)).toEqual({ text: '你好', quote: false });
    expect(applyReplyQuotePolicy('你好', true)).toEqual({ text: '你好', quote: true });
    expect(applyReplyQuotePolicy({ text: '你好' }, false)).toEqual({ text: '你好', quote: false });
    expect(applyReplyQuotePolicy({ text: '你好', quote: 'msg-1' }, false)).toEqual({
      text: '你好',
      quote: 'msg-1',
    });
    expect(applyReplyQuotePolicy({ text: '你好', quote: true }, false)).toEqual({
      text: '你好',
      quote: true,
    });
  });

  it('does not add a reply segment when the policy is off', () => {
    const content = applyReplyQuotePolicy('你好', false);
    const req = buildOneBotSendRequest({
      sessionId: 'group:123',
      content,
      replyToMessageId: '777',
    });
    const segments = req.params.message as Array<{ type: string }>;
    expect(segments.some((s) => s.type === 'reply')).toBe(false);
  });

  it('adds a reply segment when the policy is on and a message id exists', () => {
    const content = applyReplyQuotePolicy('你好', true);
    const req = buildOneBotSendRequest({
      sessionId: 'group:123',
      content,
      replyToMessageId: '777',
    });
    const segments = req.params.message as Array<{ type: string; data: Record<string, unknown> }>;
    expect(segments[0]).toEqual({ type: 'reply', data: { id: '777' } });
  });
});

describe('OneBot send: 本地媒体跨容器内联为 base64://', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function tmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-onebot-'));
    dirs.push(dir);
    return dir;
  }

  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);

  function firstImageFile(
    content: { images?: string[]; records?: string[]; videos?: string[] },
    mediaRoots?: string[],
  ): string {
    const req = buildOneBotSendRequest({
      sessionId: 'group:123',
      content,
      ...(mediaRoots ? { mediaRoots } : {}),
    });
    const segments = req.params.message as Array<{ type: string; data: Record<string, unknown> }>;
    const segment = segments.find((item) => item.type === 'image' || item.type === 'record' || item.type === 'video');
    expect(segment).toBeDefined();
    return String(segment!.data.file);
  }

  it('把存在的小图内联成 base64://，解码后与磁盘字节一致', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'small.png');
    fs.writeFileSync(file, PNG_BYTES);

    const source = firstImageFile({ images: [file] }, [dir]);
    expect(source.startsWith('base64://')).toBe(true);
    expect(Buffer.from(source.slice('base64://'.length), 'base64').equals(PNG_BYTES)).toBe(true);
  });

  it('file:// 前缀指向的本地文件同样内联', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'prefixed.png');
    fs.writeFileSync(file, PNG_BYTES);

    const source = firstImageFile({ images: [`file://${file}`] }, [dir]);
    expect(source.startsWith('base64://')).toBe(true);
    expect(Buffer.from(source.slice('base64://'.length), 'base64').equals(PNG_BYTES)).toBe(true);
  });

  it('不存在的本地路径回退 file://，保留旧行为', () => {
    const missing = path.join(tmpDir(), 'missing.png');
    expect(firstImageFile({ images: [missing] })).toBe(`file://${missing}`);
  });

  it('超过 8MB 的文件仍然走 file://，不把报文撑爆', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'big.png');
    fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024 + 1, 0x89));

    expect(firstImageFile({ images: [file] }, [dir])).toBe(`file://${file}`);
  });

  it('V2110-SEND-01: 受控根目录之外的文件绝不 base64 内联（admins.json / /etc/passwd）', () => {
    const root = tmpDir();
    const mediaRoot = path.join(root, 'data', 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    fs.writeFileSync(path.join(mediaRoot, 'ok.png'), PNG_BYTES);
    const admins = path.join(root, 'data', 'admins.json');
    fs.writeFileSync(admins, JSON.stringify([{ platform: 'onebot', uid: '10001' }]), 'utf8');

    // 受控目录内的合法 blob：正常内联。
    const ok = firstImageFile({ images: [path.join(mediaRoot, 'ok.png')] }, [mediaRoot]);
    expect(ok.startsWith('base64://')).toBe(true);
    expect(Buffer.from(ok.slice('base64://'.length), 'base64').equals(PNG_BYTES)).toBe(true);

    // 同仓库的敏感文件：不读、不内联。
    expect(firstImageFile({ images: [admins] }, [mediaRoot])).toBe(`file://${admins}`);
    expect(firstImageFile({ images: [admins] }, [mediaRoot]).includes('platform')).toBe(false);
    // 宿主机任意文件：不读、不内联。
    expect(firstImageFile({ images: ['/etc/passwd'] }, [mediaRoot])).toBe('file:///etc/passwd');
    expect(isControlledMediaPath('/etc/passwd', [mediaRoot])).toBe(false);
  });

  it('V2110-SEND-02: 符号链接穿越受控根目录同样被拒绝', () => {
    const root = tmpDir();
    const mediaRoot = path.join(root, 'data', 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    const secret = path.join(root, 'data', 'endpoints.json');
    fs.writeFileSync(secret, JSON.stringify({ endpoints: [{ apiKey: 'sk-secret' }] }), 'utf8');
    const link = path.join(mediaRoot, 'leak.png');
    fs.symlinkSync(secret, link);

    const source = firstImageFile({ images: [link] }, [mediaRoot]);
    expect(source.startsWith('base64://')).toBe(false);
    expect(source).toBe(`file://${link}`);
    expect(isControlledMediaPath(link, [mediaRoot])).toBe(false);
  });
});
