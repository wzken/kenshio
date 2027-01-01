import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, expect, it } from 'vitest';
import { MEDIA_BUNDLE_MANIFEST } from '../../src/contracts.ts';
import { createKernel } from '../../src/kernel.ts';

const MIB = 1024 * 1024;
const PNG = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X+q0sAAAAASUVORK5CYII=', 'base64',
));
const BUNDLE = zipSync({
  [MEDIA_BUNDLE_MANIFEST]: strToU8(JSON.stringify({ version: 1, assets: [] })),
});
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

it('applies the media Studio upload policies through the selected Profile and cleans temporary files', async () => {
  const tempDir = fs.realpathSync(os.tmpdir());
  const rootDir = fs.mkdtempSync(path.join(tempDir, 'kenshio-studio-upload-'));
  cleanups.push(() => {
    expect(path.dirname(fs.realpathSync(rootDir))).toBe(tempDir);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  const uploadDir = path.join(rootDir, 'data', 'cache', 'webui-uploads');
  const expectNoUploads = () => expect(fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : []).toEqual([]);
  const password = randomUUID();
  const listening = Promise.withResolvers<number>();
  const ctx = await createKernel({
    rootDir, safeMode: true, registerSignalHandlers: false,
    webuiListen: true, webuiPort: 0, webuiPassword: password, onWebuiListening: listening.resolve,
  });
  cleanups.push(() => ctx.root.fiber.dispose());
  const base = `http://127.0.0.1:${await listening.promise}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  expect(login.status).toBe(200);
  const { token } = await login.json() as { token: string };
  const auth = { 'X-Kenshio-Token': token };

  for (const scenario of [
    {
      endpoint: '/api/media/upload?scopeKey=global&confirmPublic=1', type: 'application/octet-stream', body: PNG,
      limit: 20 * MIB, chunkedOverrun: true, expected: { asset: { mime: 'image/png', scopeKey: 'global' } },
    },
    {
      endpoint: '/api/media/import', type: 'application/zip', body: BUNDLE,
      limit: 64 * MIB, chunkedOverrun: false, expected: { imported: 0, rejected: [] },
    },
  ]) {
    const url = `${base}${scenario.endpoint}`;
    const post = (body: Uint8Array<ArrayBuffer>, type = scenario.type) => fetch(url, {
      method: 'POST', headers: { ...auth, 'Content-Type': type }, body,
    });
    const wrongType = await post(scenario.body, 'text/plain');
    expect(wrongType.status, scenario.endpoint).toBe(415);
    await wrongType.text();
    expectNoUploads();

    const empty = await post(new Uint8Array());
    expect(empty.status, scenario.endpoint).toBe(400);
    expect(await empty.json()).toMatchObject({ error: '上传内容为空' });
    expectNoUploads();

    const oversize = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const framing = scenario.chunkedOverrun
        ? { 'Transfer-Encoding': 'chunked' }
        : { 'Content-Length': scenario.limit + 1 };
      const req = http.request(url, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': scenario.type, ...framing },
      }, (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(scenario.chunkedOverrun ? Buffer.alloc(scenario.limit + 1) : undefined);
    });
    expect(oversize.status, scenario.endpoint).toBe(413);
    expect(oversize.body).toContain(`${scenario.limit / MIB}MB`);
    expectNoUploads();

    const success = await post(scenario.body);
    expect(success.status, scenario.endpoint).toBe(200);
    expect(await success.json()).toMatchObject(scenario.expected);
    expect(fs.readdirSync(uploadDir)).toEqual([]);
  }
});
