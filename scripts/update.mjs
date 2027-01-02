#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readUpdateBuild } from '../src/plugins/webui/version.ts';
import { discover } from '../src/runtime/update-discovery.ts';

const usage = `node scripts/update.mjs check|preview [--channel stable|beta|dev]
node scripts/update.mjs check|preview|tick|recover --host /srv/kenshio
node scripts/update.mjs apply --host /srv/kenshio --confirm <演练通过的清单 SHA-256>`;

export async function runUpdate(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { host: { type: 'string' }, channel: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) return { usage };
  const [command] = positionals;
  const { host: hostDir, confirm, channel } = values;
  if (positionals.length !== 1 || (command === 'apply' ? !/^[0-9a-f]{64}$/.test(confirm ?? '') : confirm !== undefined)) throw new Error(usage);
  if (hostDir !== undefined) {
    if (!hostDir || channel !== undefined) throw new Error(usage);
    const { runHost } = await import('./update/controller.mjs');
    return runHost({ hostDir, command, confirm });
  }
  if (!['check', 'preview'].includes(command) || !['stable', 'beta', 'dev'].includes(channel ?? 'stable')) throw new Error(usage);
  const current = readUpdateBuild(fileURLToPath(new URL('../', import.meta.url)));
  const result = await discover({ current, channel: channel ?? 'stable' });
  return { current, ...result, readOnly: true, guidance: current.distribution === 'docker'
    ? '请由原 Compose 项目核对签名镜像摘要、挂载和备份；容器不会控制 Docker。'
    : '仅核对版本。部署前请在独立副本验证数据和插件；受管发行版需由宿主执行 preview。' };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await runUpdate(process.argv.slice(2));
    console.log(result.usage ?? JSON.stringify(result, null, 2));
    if (['diverged', 'blocked', 'failed', 'rolled-back', 'busy'].includes(result.phase ?? result.state)
      || (process.argv[2] === 'apply' && result.phase !== 'verified')) process.exitCode = 1;
  } catch {
    console.error(`未执行或未能确认更新。请核对命令、网络、宿主授权和事务记录。\n${usage}`);
    process.exitCode = 1;
  }
}
