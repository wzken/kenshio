#!/usr/bin/env node
/**
 * Download the Transformers.js-compatible Xenova/bge-m3 quantized snapshot used
 * by the `full` Docker image (and optionally by `slim`, which normally fetches
 * into data/models at first use).
 *
 * Usage:
 *   node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8
 *   node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8 --mirror https://hf-mirror.com
 *   node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8 --check
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const REQUIRED_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/model_quantized.onnx',
];
const OPTIONAL_FILES = [
  'special_tokens_map.json',
  'sentencepiece.bpe.model',
  'preprocessor_config.json',
];

function parseArgs(argv) {
  const opts = { dest: 'models/bge-m3-q8', mirror: process.env.KENSHIO_MODEL_MIRROR || 'https://huggingface.co', model: 'Xenova/bge-m3', force: false, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--dest': opts.dest = take(); break;
      case '--mirror': opts.mirror = take(); break;
      case '--model': opts.model = take(); break;
      case '--force': opts.force = true; break;
      case '--check': opts.check = true; break;
      case '-h':
      case '--help':
        console.log('Usage: node scripts/fetch-bge-m3.mjs [--dest DIR] [--mirror URL] [--model ID] [--force] [--check]');
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function human(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export async function downloadFile(url, targetPath, { force = false } = {}) {
  if (!force && fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0) {
    console.log(`[model] skip ${targetPath} (${human(fs.statSync(targetPath).size)})`);
    return false;
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.part-${process.pid}`;
  console.log(`[model] GET ${url}`);
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Kenshio-Model-Fetcher' } });
  if (!res.ok || !res.body) {
    const status = `${res.status} ${res.statusText}`;
    if (res.body) await res.body.cancel().catch(() => {});
    throw new Error(`Download failed (${status}) for ${url}`);
  }
  const total = Number(res.headers.get('content-length') || 0);
  let received = 0;
  let lastLog = 0;
  const counter = new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (total > 0 && received - lastLog >= 64 * 1024 * 1024) {
        lastLog = received;
        console.log(`[model]   ${human(received)} / ${human(total)} (${Math.round((received / total) * 100)}%)`);
      }
      controller.enqueue(chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(res.body.pipeThrough(counter)),
      fs.createWriteStream(tmpPath),
    );
    if (received === 0) throw new Error(`Downloaded empty file: ${url}`);
    fs.renameSync(tmpPath, targetPath);
    console.log(`[model] saved ${targetPath} (${human(received)})`);
    return true;
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export async function fetchBgeM3({ dest, mirror = 'https://huggingface.co', model = 'Xenova/bge-m3', force = false, check = false } = {}) {
  const destDir = path.resolve(dest);
  const base = mirror.replace(/\/+$/, '');
  if (check) {
    for (const file of REQUIRED_FILES) {
      const full = path.join(destDir, file);
      if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
        throw new Error(`Missing model file: ${full}`);
      }
      console.log(`[model] ok ${file} (${human(fs.statSync(full).size)})`);
    }
    return { destDir, downloaded: 0 };
  }

  let downloaded = 0;
  for (const file of REQUIRED_FILES) {
    const url = `${base}/${model}/resolve/main/${file}?download=true`;
    if (await downloadFile(url, path.join(destDir, file), { force })) downloaded += 1;
  }
  for (const file of OPTIONAL_FILES) {
    const url = `${base}/${model}/resolve/main/${file}?download=true`;
    try {
      if (await downloadFile(url, path.join(destDir, file), { force })) downloaded += 1;
    } catch (err) {
      console.warn(`[model] optional ${file} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const file of REQUIRED_FILES) {
    const full = path.join(destDir, file);
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) throw new Error(`Model file missing after download: ${full}`);
  }
  console.log(`[model] ready at ${destDir}`);
  return { destDir, downloaded };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    await fetchBgeM3(opts);
  } catch (err) {
    console.error(`[model] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
