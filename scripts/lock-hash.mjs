#!/usr/bin/env node
/**
 * Kenshio dependency lock fingerprint.
 *
 * The value written to `/app/node_modules/.kenshio-lock-hash` at image build
 * time MUST equal the `lockHash` in every core `release.json` built from the
 * same lockfile. Keep this helper as the single source of truth for both.
 *
 * Usage:  node scripts/lock-hash.mjs [rootDir]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function computeLockHash(rootDir = process.cwd()) {
  const lockPath = path.join(path.resolve(rootDir), 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    throw new Error(`package-lock.json not found at ${lockPath}`);
  }
  return crypto.createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex');
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    const rootDir = process.argv[2] || process.cwd();
    process.stdout.write(`${computeLockHash(rootDir)}\n`);
  } catch (err) {
    console.error(`[lock-hash] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
