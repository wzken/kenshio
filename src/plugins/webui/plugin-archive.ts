import { crc32 } from 'node:zlib';
import { inflateSync } from 'fflate';

const MiB = 1024 * 1024;
export const MAX_ARCHIVE = 8 * MiB;
const MAX_EXPANDED = 24 * MiB;
const MAX_ENTRIES = 512;
export const INSTALL_SOURCE_FILE = '.kenshio-source.json';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function checkPath(name: string): void {
  const parts = name.split('/');
  if (name.length > 300 || parts.length > 12 || parts.some((part) =>
    !/^[\p{L}\p{N}_.@+-][\p{L}\p{N}_.@+ -]{0,159}$/u.test(part) || Buffer.byteLength(part) > 255 || /[. ]$/.test(part)
    || part.normalize('NFKC').toLowerCase() === INSTALL_SOURCE_FILE
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    || /^(?:\.git|\.kenshio-snapshot-complete|node_modules.*|package\.json)$/i.test(part))) {
    throw new Error('ZIP 含不支持的路径、依赖目录或包描述文件');
  }
}

/** fflate's unzip filter omits Unix file kind and CRC. Read classic ZIP headers
 * before inflating, then materialize regular files only (never archive modes). */
export function readPluginArchive(archive: Uint8Array) {
  const invalid = new Error('ZIP 结构、文件类型、长度或校验和无效');
  if (archive.length > MAX_ARCHIVE || archive.length < 22) throw invalid;
  const zip = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const u16 = (offset: number) => zip.readUInt16LE(offset);
  const u32 = (offset: number) => zip.readUInt32LE(offset);
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06'), zip.length - 22);
  if (end < 0 || end + 22 + u16(end + 20) !== zip.length || u32(end + 4) !== 0) throw invalid;
  const count = u16(end + 10);
  const start = u32(end + 16);
  if (!count || count > MAX_ENTRIES || count !== u16(end + 8) || start + u32(end + 12) !== end) throw invalid;
  const files = new Map<string, Uint8Array>();
  const names = new Map<string, 'directory' | 'implicit' | 'file'>();
  let offset = start;
  let nextLocal = 0;
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50 || u16(offset + 34)) throw invalid;
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const crc = u32(offset + 16);
    const packed = u32(offset + 20);
    const size = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const kind = u32(offset + 38) >>> 28;
    const local = u32(offset + 42);
    const rawName = zip.subarray(offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + u16(offset + 30) + u16(offset + 32);
    if (offset > end || flags & ~0x080e || (method !== 0 && method !== 8) || local !== nextLocal
      || local + 30 > start || u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method
      || u16(local + 26) !== nameLength || !zip.subarray(local + 30, local + 30 + nameLength).equals(rawName)) throw invalid;
    const data = local + 30 + nameLength + u16(local + 28);
    const stop = data + packed;
    if (stop > start) throw invalid;
    const info = flags & 8 ? stop + (u32(stop) === 0x08074b50 ? 4 : 0) : local + 14;
    nextLocal = flags & 8 ? info + 12 : stop;
    if (nextLocal > start || u32(info) !== crc || u32(info + 4) !== packed || u32(info + 8) !== size) throw invalid;

    const raw = decoder.decode(rawName);
    const directory = raw.endsWith('/');
    if ((kind && kind !== (directory ? 4 : 8)) || (directory && size)) throw invalid;
    const name = directory ? raw.slice(0, -1) : raw;
    checkPath(name);
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key) && !(directory && names.get(key) === 'implicit')) throw new Error('ZIP 存在重复路径');
    for (let slash = key.indexOf('/'); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      const parent = key.slice(0, slash);
      if (names.get(parent) === 'file') throw new Error('ZIP 文件与目录路径冲突');
      if (!names.has(parent)) names.set(parent, 'implicit');
    }
    names.set(key, directory ? 'directory' : 'file');
    bytes += size;
    if (bytes > MAX_EXPANDED || size > MAX_ARCHIVE) throw new Error('解压后总大小超过 24 MiB 或单文件超过 8 MiB');
    const compressed = zip.subarray(data, stop);
    // One spare byte distinguishes a truncated result from an exact-size match.
    const content = method === 8 ? inflateSync(compressed, { out: new Uint8Array(size + 1) }) : compressed;
    if (content.length !== size || crc32(content) !== crc) throw invalid;
    if (!directory) files.set(name, content);
  }
  if (offset !== end || nextLocal !== start) throw invalid;
  const prefix = files.has('plugin.json') ? '' : `${[...files.keys()][0]?.split('/')[0]}/`;
  const entries = new Map<string, Uint8Array>();
  for (const [name, content] of files) {
    if (!name.startsWith(prefix)) throw new Error('ZIP 必须只包含一个插件目录');
    const relative = name.slice(prefix.length);
    if (relative.endsWith('/plugin.json')) throw new Error('ZIP 含嵌套插件');
    entries.set(relative, content);
  }
  return { entries, bytes };
}
