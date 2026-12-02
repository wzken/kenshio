import fs from 'node:fs';
import path from 'node:path';

const FALLBACK_VERSION = '0.1.0';
const VERSION_SEGMENT_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/** 读取源码检出（或镜像内）的 package.json 版本；缺失/损坏时回落到 `0.1.0`。 */
export function readPackageVersion(rootDir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version.trim()
      ? pkg.version.trim()
      : FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/**
 * 生产态 `/app/core/current` 是指向 `core/releases/<version>` 的软链接：
 * 目录名才是**实际运行中的核心版本**（A/B 更新后立即变化，而镜像内 package.json 不变）。
 * 源码检出/测试环境没有该软链接时回落到 package.json。
 */
export function readCurrentVersion(rootDir: string): string {
  try {
    const link = path.join(rootDir, 'core', 'current');
    if (fs.lstatSync(link).isSymbolicLink()) {
      const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
      const version = path.basename(target);
      if (VERSION_SEGMENT_RE.test(version) && !version.includes('..')) return version;
    }
  } catch {
    // 尚未初始化 core/current：首次启动或源码检出
  }
  return readPackageVersion(rootDir);
}
