import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isKernelEntryPoint } from '../src/kernel.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('kernel entrypoint detection', () => {
  it('recognizes a symlinked /app/src/kernel.ts entry path', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-kernel-entry-'));
    tempDirs.push(root);
    const realKernel = path.join(root, 'kernel-real.ts');
    const linkDir = path.join(root, 'src');
    const linkedKernel = path.join(linkDir, 'kernel.ts');
    fs.writeFileSync(realKernel, 'export const ok = true;\n');
    fs.mkdirSync(linkDir);
    fs.symlinkSync(realKernel, linkedKernel);

    expect(isKernelEntryPoint(linkedKernel, pathToFileURL(realKernel).href)).toBe(true);
    expect(isKernelEntryPoint(realKernel, pathToFileURL(linkedKernel).href)).toBe(true);
    expect(isKernelEntryPoint(realKernel, pathToFileURL(path.join(root, 'other.ts')).href)).toBe(false);
    expect(isKernelEntryPoint(undefined, pathToFileURL(realKernel).href)).toBe(false);
  });
});
