export interface ResearchSource {
  host: string; title: string; url: string; excerpt: string; read: boolean;
  engines: string[]; queries: string[];
}
export interface ResearchBase {
  id: number; name: string; visibility: string; scopeKey: string; botId?: string; personaId?: string;
}

/** 只允许经预览的摘录和出处进入上传请求。不要展开报告或来源对象。 */
export function selectedUploads(report: { id: string; sources: ResearchSource[] }, base: ResearchBase, checked: number[], confirmed: boolean) {
  if (!confirmed || !checked.length || !base.scopeKey || !Number.isSafeInteger(base.id) || base.id < 1) return [];
  return [...new Set(checked)].map((index) => {
    const source = report.sources[index];
    if (!source?.excerpt.trim()) throw new Error('所选来源没有可用摘录');
    return { index, body: {
      baseId: base.id, scopeKey: base.scopeKey, filename: `research-${report.id}-${index + 1}.md`,
      title: source.title, format: 'md', sourceUrl: source.url,
      content: `来源：${source.url}\n\n${source.read ? '正文摘录' : '搜索摘要'}（未核实）：\n${source.excerpt}`,
    } };
  });
}
