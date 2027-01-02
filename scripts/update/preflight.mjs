import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CONTRACT_VERSION } from '../../src/contracts.ts';
import { LEDGER_SCHEMA_VERSION } from '../../src/ledger/schema.ts';
import { versionChannel } from '../../src/shared/update.ts';
import { checkSpace, digest, directory, hostDirectory, inside, json, record, Refusal, requireSafe, stat, walk } from './inspect-files.mjs';
import { inspectLedger } from './inspect-ledger.mjs';
import { inspectConfig, inspectTools, inventory } from './inspect-config.mjs';

const mib = 1024n * 1024n;
const identity = '无法核实安装版本与可信发行清单，请人工核对安装来源';
const modified = '发行文件存在本地修改、缺失或新增，请先人工核对并备份';

function supportsNode(version) {
  if (typeof version !== 'string' || versionChannel(version) !== 'stable') return false;
  const actual = process.versions.node.split('.').map(Number);
  for (const [index, n] of version.split('.').map(Number).entries()) {
    if (actual[index] !== n) return actual[index] > n;
  }
  return true;
}

function checkBuild(build) {
  requireSafe(record(build) && build.formatVersion === 1 && typeof build.version === 'string' && build.channel
    && versionChannel(build.version) === build.channel && build.distribution === 'archive'
    && typeof build.revision === 'string' && /^[0-9a-f]{40}$/.test(build.revision)
    && record(build.files) && record(build.bundledFiles) && Object.keys(build.bundledFiles).length > 0, identity);
  requireSafe(build.ledgerSchema === LEDGER_SCHEMA_VERSION, '账本格式不兼容，不支持自动迁移');
  requireSafe(build.pluginContract === CONTRACT_VERSION, '插件 SDK 契约版本不兼容，请先核对插件');
  requireSafe(supportsNode(build.nodeMinimum) && supportsNode('22.18.0'), '宿主 Node.js 版本不满足发行要求');
  const official = Object.fromEntries(Object.entries(build.files).filter(([key]) => key.startsWith('bundled-plugins/'))
    .map(([key, hash]) => [key.slice('bundled-plugins/'.length), hash]));
  requireSafe(isDeepStrictEqual(official, build.bundledFiles), '官方插件摘要与发行文件清单不一致');
  for (const name of ['package.json', 'package-lock.json', 'src/kernel.ts', 'public/index.html', 'config-schemas.json']) {
    requireSafe(Object.hasOwn(build.files, name), identity);
  }
}

// A source tree is not a release. Even if every recorded file matches, the
// activation adapter copies plugins/ as a unit; never move or filter it here.
function checkMixed(root, pluginsDir, current) {
  if (stat(path.join(root, 'bundled-plugins'))) return;
  const manifest = current?.bundledFiles;
  requireSafe(record(manifest) && Object.keys(manifest).length, '源码混装缺少可信官方插件摘要，请人工分离用户插件');
  const matched = new Set();
  walk(pluginsDir, (file, key, entry) => {
    if (!Object.hasOwn(manifest, key)) return;
    requireSafe(digest(file, entry) === manifest[key], '混装目录内的官方插件存在本地修改或同名冲突，请人工核对');
    matched.add(key);
  });
  requireSafe(matched.size === Object.keys(manifest).length, '混装目录不符合可信官方清单，请人工核对缺失或冲突文件');
  throw new Refusal('已识别混装的官方文件，请先人工分离用户插件并安装标准发行版');
}

function verifyTree(dir, build, installed) {
  const pending = new Set(Object.keys(build.files));
  const mutable = new Set(['data', 'plugins', 'core', 'models', 'node_modules', 'update-control', '.env']);
  const trusted = (_name, entry) => requireSafe(entry.uid === BigInt(process.geteuid()) && !(entry.mode & 0o6022n),
    '发行代码、宿主凭据或控制目录权限不安全');
  let size = 0n;
  walk(dir, (file, key, entry) => {
    trusted(key, entry);
    if (key === 'build-info.json') return;
    size += entry.size;
    requireSafe(size <= 256n * mib && pending.delete(key) && digest(file, entry) === build.files[key],
      key.startsWith('bundled-plugins/') ? '官方插件存在本地修改或未登记文件，请人工核对' : modified);
  }, (name, entry) => {
    if (!mutable.has(name)) return false;
    requireSafe(installed && (name === '.env' ? entry.isFile() : entry.isDirectory()), '发行目录中混入运行数据或异常挂载');
    if (name === '.env' || name === 'update-control' || name === 'node_modules') trusted(name, entry);
    return true;
  }, trusted);
  requireSafe(!pending.size, modified);
  requireSafe(isDeepStrictEqual(json(path.join(dir, 'build-info.json')), build), identity);
  const pkg = json(path.join(dir, 'package.json'));
  const lock = json(path.join(dir, 'package-lock.json'));
  requireSafe(pkg?.name === 'kenshio' && pkg.version === build.version && lock?.version === build.version
    && lock.packages?.['']?.version === build.version && pkg.engines?.node === `>=${build.nodeMinimum}`, identity);
  return size;
}

/** The host supplies the trusted installed record and already verified signed
 * target. Both phases independently rescan disk. No imports relative to inputs. */
export async function preflight(options) {
  let problem = '目录缺失、重叠或包含链接，请核对宿主路径';
  try {
    const { root, candidateRoot, dataDir, pluginsDir, stageDir, current, build, phase = 'initial', requiredBytes = 0 } = options;
    if (!['initial', 'stopped'].includes(phase)) throw new Error();
    for (const dir of [root, candidateRoot, path.dirname(dataDir), path.dirname(pluginsDir)]) hostDirectory(dir);
    for (const dir of [dataDir, pluginsDir]) directory(dir);
    if (stageDir !== undefined) hostDirectory(stageDir);
    for (const [a, b] of [[root, candidateRoot], [dataDir, pluginsDir], [candidateRoot, dataDir], [candidateRoot, pluginsDir]]) {
      if (inside(a, b) || inside(b, a)) throw new Error();
    }
    for (const [name, dir] of [['data', dataDir], ['plugins', pluginsDir]]) {
      const local = path.join(root, name);
      if (inside(dir, root) || ((inside(root, dir) || stat(local)) && local !== dir)
        || (stageDir && inside(dir, stageDir))) throw new Error();
    }
    if (stageDir && (inside(root, stageDir) || inside(candidateRoot, stageDir))) throw new Error();
    problem = '数据或插件目录存在链接、特殊文件或读取异常，请人工核对';
    const inputs = inventory(dataDir, pluginsDir);
    checkMixed(root, pluginsDir, current);
    problem = identity;
    checkBuild(current);
    checkBuild(build);
    requireSafe(current.revision !== build.revision, '当前与目标构建相同，无需切换');
    problem = modified;
    const oldBytes = verifyTree(root, current, true);
    const newBytes = verifyTree(candidateRoot, build, false);
    problem = '无法确认备份与暂存空间，请检查宿主磁盘';
    if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) throw new Error();
    let runtimeBytes = inputs.bytes;
    let dependencyBytes = 0n;
    for (const name of ['core', 'models', 'node_modules']) {
      const dir = path.join(root, name);
      if (stat(dir)) walk(dir, (_file, _key, entry) => {
        if (name === 'node_modules') dependencyBytes += entry.size;
        else runtimeBytes += entry.size;
      });
    }
    const estimate = oldBytes + newBytes + runtimeBytes * 3n + dependencyBytes * 2n + 64n * mib;
    checkSpace(stageDir ?? candidateRoot, BigInt(requiredBytes) > estimate ? BigInt(requiredBytes) : estimate);
    problem = '插件清单、系统设置或已保存配置不兼容，请人工核对';
    const { enabledUsers, official } = inspectConfig({ root, candidateRoot, stageDir }, inputs);
    // A still-running module may already be disabled or absent on disk.
    // Runtime evidence can add a review requirement, never waive one.
    for (const id of options.runningPlugins ?? []) {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) throw new Error();
      if (!official.has(id)) enabledUsers.add(id);
    }
    problem = '工具策略、MCP 或技能数据结构不兼容，请核对备份';
    inspectTools(inputs.data);
    problem = '账本无法安全读取或完整性检查失败，请核对备份';
    inspectLedger(dataDir, stageDir);
    // Names go only to the host's private receipt, not to the public report.
    options.onUserPlugins?.([...enabledUsers].sort());
    return { ok: true, issues: [], ...(enabledUsers.size ? { unverifiedUsers: enabledUsers.size } : {}) };
  } catch (error) {
    return { ok: false, issues: [error instanceof Refusal ? error.message : problem] };
  }
}
