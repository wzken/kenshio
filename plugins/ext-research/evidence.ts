import { assertPublicHttpUrl } from '#kenshio/sdk';
import type { SearchHit } from './providers.ts';

export interface ResearchHit extends SearchHit { engine?: string }
export interface Evidence {
  title: string;
  url: string;
  host: string;
  engines: string[];
  queries: string[];
  excerpt: string;
  read: boolean;
}

function fingerprint(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

/** 保留原始可访问 URL；仅用规范键合并追踪参数、锚点和参数顺序差异。 */
export function collectEvidence(rows: Array<ResearchHit & { query: string }>, limit: number) {
  const unique = new Map<string, Evidence & { content?: string }>();
  for (const hit of rows) {
    if (hit.url.length > 2048) continue;
    let link: URL;
    try { link = new URL(assertPublicHttpUrl(hit.url)); } catch { continue; }
    const url = link.href;
    if (url.length > 2048) continue;
    const host = link.hostname.replace(/^www\./, '').replace(/\.$/, '');
    link.hash = '';
    for (const key of [...link.searchParams.keys()]) {
      if (/^(utm_.+|gclid|fbclid|msclkid)$/i.test(key)) link.searchParams.delete(key);
    }
    link.searchParams.sort();
    const source: Evidence & { content?: string } = unique.get(link.href) ?? {
      title: (hit.title || host).replace(/\s+/g, ' ').slice(0, 160), host, url,
      engines: [], queries: [], excerpt: '', read: false,
    };
    if (hit.engine && !source.engines.includes(hit.engine)) source.engines.push(hit.engine);
    if (!source.queries.includes(hit.query)) source.queries.push(hit.query);
    if (hit.snippet.length > source.excerpt.length) source.excerpt = hit.snippet.trim().slice(0, 600);
    if (hit.content && hit.content.length > (source.content?.length ?? 0)) source.content = hit.content;
    unique.set(link.href, source);
  }
  // 每个站点先取一篇，再轮询剩余条目；同摘要的转载不占精读名额。
  const copies = new Set<string>();
  const groups = new Map<string, Array<Evidence & { content?: string }>>();
  for (const item of unique.values()) {
    const key = fingerprint(item.excerpt || item.content?.slice(0, 600) || '');
    if (key.length >= 32 && copies.has(key)) continue;
    copies.add(key);
    const group = groups.get(item.host) ?? [];
    group.push(item);
    groups.set(item.host, group);
  }
  const selected: Array<Evidence & { content?: string }> = [];
  for (let i = 0; selected.length < limit; i++) {
    const next = [...groups.values()].flatMap((items) => items[i] ?? []);
    if (!next.length) break;
    selected.push(...next);
  }
  return selected.slice(0, limit);
}

function observations(text: string) {
  const units = new Map<string, string>();
  const sentences = new Set<string>();
  for (const m of text.matchAll(/(?<![\d.,+-])([+-]?\d{1,12}(?:,\d{3}){0,3}(?:\.\d{1,6})?)\s*(%|％|万元|亿元|美元|元|年|天|小时|公里|人|倍)/gu)) {
    const unit = m[2]!.normalize('NFKC');
    if (!units.has(unit)) units.set(unit, m[1]!);
  }
  for (const part of text.split(/[。！？!?；;\n]/)) {
    const sentence = part.trim();
    if (sentence.length >= 12 && sentence.length <= 160) sentences.add(sentence);
  }
  return { units, sentences, key: fingerprint(text) };
}

/** 只比较可直接定位的文本、数值与单位，不推断立场、发布者关系或真伪。 */
export function compareEvidence(sources: Evidence[]): string[] {
  const lines: string[] = [];
  const facts = sources.map((s) => observations(s.excerpt));
  for (const [i, a] of sources.entries()) {
    for (const [j, b] of sources.entries()) {
      if (j <= i || a.host === b.host || !a.excerpt || !b.excerpt) continue;
      const pair = `[${i + 1}] 与 [${j + 1}]`;
      const left = facts[i]!;
      const right = facts[j]!;
      const repeated = [...left.sentences].find((s) => right.sentences.has(s));
      if (left.key === right.key) {
        lines.push(`${pair} 摘录相同，可能同源。`);
      } else if (repeated) {
        lines.push(`${pair} 均出现「${repeated.slice(0, 48)}${repeated.length > 48 ? '…' : ''}」，可能存在转载。`);
      } else {
        const common = [...left.units.keys()].filter((unit) => right.units.has(unit));
        const unit = common.find((key) => left.units.get(key) !== right.units.get(key)) ?? common[0];
        if (!unit) continue;
        const x = left.units.get(unit), y = right.units.get(unit);
        lines.push(`${pair} ${x === y ? `均提及 ${x}${unit}` : `分别提及 ${x}${unit}、${y}${unit}`}，需核对对象、日期与统计口径。`);
      }
      if (lines.length >= 4) return lines;
    }
  }
  if (!lines.length) lines.push(new Set(sources.filter((s) => s.excerpt).map((s) => s.host)).size < 2
    ? '有摘录的站点不足两个，无法跨站比对。' : '未找到可直接对照的同单位数值，请逐条核对原文。');
  return lines;
}
