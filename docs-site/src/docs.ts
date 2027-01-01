import whatIsKenshioMd from '../../docs/guide/what-is-kenshio.md?raw';
import webuiMd from '../../docs/guide/webui.md?raw';
import providersMd from '../../docs/guide/providers.md?raw';
import platformQqMd from '../../docs/guide/platform-qq.md?raw';
import telegramMd from '../../docs/guide/platform-telegram.md?raw';
import containerMd from '../../docs/container.md?raw';
import packagesMd from '../../docs/plugin-packages.md?raw';
import faqMd from '../../docs/FAQ.md?raw';
import pluginDevMd from '../../docs/guide/plugin-dev.md?raw';
import pluginToolsMd from '../../docs/guide/plugin-tools.md?raw';
import pluginMessagingMd from '../../docs/guide/plugin-messaging.md?raw';
import pluginConfigStorageMd from '../../docs/guide/plugin-config-storage.md?raw';
import pluginAiJobsMd from '../../docs/guide/plugin-ai-jobs.md?raw';
import pluginWebuiMd from '../../docs/guide/plugin-webui.md?raw';
import roadmapMd from '../../docs/guide/roadmap.md?raw';

export interface DocHeading {
  id: string;
  text: string;
  level: 2 | 3;
}

export interface DocPage {
  slug: string;
  source: string;
  title: string;
  group: string;
  summary: string;
  markdown: string;
  headings: DocHeading[];
}

export interface DocGroup {
  title: string;
  items: DocPage[];
}

export interface SearchHit {
  slug: string;
  pageTitle: string;
  group: string;
  sectionId?: string;
  sectionTitle?: string;
  snippet: string;
  score: number;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

export function slugifyHeading(raw: string): string {
  const cleaned = stripInlineMarkdown(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
  return cleaned || 'section';
}

export function createHeadingIdGenerator(): (rawText: string) => string {
  const seen = new Map<string, number>();
  return (rawText: string) => {
    const base = slugifyHeading(rawText);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };
}

export function extractHeadings(markdown: string): DocHeading[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const nextId = createHeadingIdGenerator();
  const headings: DocHeading[] = [];
  let inCodeFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = stripInlineMarkdown(match[2]);
    headings.push({
      id: nextId(match[2]),
      text,
      level,
    });
  }
  return headings;
}

function makeDoc(
  slug: string,
  title: string,
  group: string,
  summary: string,
  markdown: string,
  source = `docs/guide/${slug}.md`,
): DocPage {
  return {
    slug,
    source,
    title,
    group,
    summary,
    markdown,
    headings: extractHeadings(markdown),
  };
}

export const DOC_GROUPS: DocGroup[] = [
  {
    title: '入门与使用',
    items: [
      makeDoc(
        'what-is-kenshio',
        '什么是 Kenshio',
        '入门与使用',
        '自托管助手、长期记忆、模型选择和数据边界',
        whatIsKenshioMd,
      ),
      makeDoc('container', 'Docker 部署', '入门与使用', '从全新部署到备份、更新和排障', containerMd, 'docs/container.md'),
      makeDoc(
        'webui',
        'WebUI 控制台指南',
        '入门与使用',
        '首次启动、导航地图、2FA 恢复码登录与日志诊断导出',
        webuiMd,
      ),
      makeDoc(
        'providers',
        '接入大模型服务商',
        '入门与使用',
        '设置主聊天模型、六项任务的主备路由与向量引擎',
        providersMd,
      ),
      makeDoc(
        'platform-qq',
        '接入 QQ（OneBot v11）',
        '入门与使用',
        'NapCat / Lagrange 正反向 WebSocket 对接、群聊唤醒与排障',
        platformQqMd,
      ),
      makeDoc('platform-telegram', '接入 Telegram', '入门与使用', '创建机器人、配置令牌与检查连接', telegramMd),
      makeDoc('plugin-packages', '安装与管理插件', '入门与使用', '安装、启停、换源、回滚与清理', packagesMd, 'docs/plugin-packages.md'),
      makeDoc('faq', '常见问题', '入门与使用', '登录、模型、记忆、插件与工作区排障', faqMd, 'docs/FAQ.md'),
    ],
  },
  {
    title: '插件开发',
    items: [
      makeDoc(
        'plugin-dev',
        '快速开始与生命周期',
        '插件开发',
        '目录规范、#kenshio/sdk 唯一入口、inject 与 ctx.effect 自动清理',
        pluginDevMd,
      ),
      makeDoc(
        'plugin-tools',
        '指令、工具与多轮等待器',
        '插件开发',
        'registerTool 0-Token 斜杠指令、守卫、回合规则与 waitNextReply',
        pluginToolsMd,
      ),
      makeDoc(
        'plugin-messaging',
        '消息收发与交互产物',
        '插件开发',
        'ReplyContent 多模态、createActionCardBlock、createDeliverable 与主动推送',
        pluginMessagingMd,
      ),
      makeDoc(
        'plugin-config-storage',
        '配置表单、存储与日志',
        '插件开发',
        'PluginConfigSchema（含 model/persona/scope）、createPluginJsonStore 与 pluginLogger',
        pluginConfigStorageMd,
      ),
      makeDoc(
        'plugin-ai-jobs',
        '调用 AI、认知账本与任务',
        '插件开发',
        'ctx.llm 对话与结构化判断、ctx.cognitive 只读查询与 ctx.jobs 后台任务',
        pluginAiJobsMd,
      ),
      makeDoc(
        'plugin-webui',
        'WebUI 路由与扩展页',
        '插件开发',
        'ctx.webui.registerRoute、registerPage、同源鉴权与命名空间隔离',
        pluginWebuiMd,
      ),
    ],
  },
  {
    title: '演进方向',
    items: [
      makeDoc(
        'roadmap',
        '路线图与演进方向',
        '演进方向',
        'v2 已交付里程碑、下一阶段计划与架构取舍边界',
        roadmapMd,
      ),
    ],
  },
];

export const ALL_DOCS: DocPage[] = DOC_GROUPS.flatMap((group) => group.items);

// Markdown is shared with GitHub. Keep paths relative to the source, not the built site's URL.
export function docHref(page: DocPage, href: string): string | undefined {
  if (/^https?:\/\//i.test(href)) return href;
  if (/^[a-z][\w+.-]*:|^[/\\]/i.test(href)) return;
  const target = new URL(href, `https://docs.local/${page.source}`);
  const path = target.pathname.slice(1);
  const local = ALL_DOCS.find(doc => doc.source === path);
  if (local) return `#${local.slug}${target.hash ? `/${target.hash.slice(1)}` : ''}`;
  const view = path.endsWith('/') ? 'tree' : 'blob';
  return `https://github.com/wzken/kenshio/${view}/main/${path}${target.hash}`;
}

export function getDocBySlug(slug: string): DocPage {
  return ALL_DOCS.find((doc) => doc.slug === slug) ?? ALL_DOCS[0];
}

export function getNeighborDocs(slug: string): { prev: DocPage | null; next: DocPage | null } {
  const index = ALL_DOCS.findIndex((doc) => doc.slug === slug);
  if (index === -1) return { prev: null, next: null };
  return {
    prev: index > 0 ? ALL_DOCS[index - 1] : null,
    next: index < ALL_DOCS.length - 1 ? ALL_DOCS[index + 1] : null,
  };
}

export function searchDocs(query: string): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return ALL_DOCS.map((doc) => ({
      slug: doc.slug,
      pageTitle: doc.title,
      group: doc.group,
      snippet: doc.summary,
      score: 1,
    }));
  }

  const hits: SearchHit[] = [];

  for (const doc of ALL_DOCS) {
    const titleMatch = doc.title.toLowerCase().includes(q) || doc.summary.toLowerCase().includes(q);
    if (titleMatch) {
      hits.push({
        slug: doc.slug,
        pageTitle: doc.title,
        group: doc.group,
        snippet: doc.summary,
        score: doc.title.toLowerCase().includes(q) ? 100 : 75,
      });
    }

    const lines = doc.markdown.replace(/\r\n/g, '\n').split('\n');
    const nextId = createHeadingIdGenerator();
    let currentSectionId: string | undefined;
    let currentSectionTitle: string | undefined;
    let inCodeFence = false;
    let sectionHits = 0;

    for (const rawLine of lines) {
      if (/^```/.test(rawLine.trim())) {
        inCodeFence = !inCodeFence;
        continue;
      }
      if (inCodeFence) continue;

      const headingMatch = /^(#{2,3})\s+(.+?)\s*$/.exec(rawLine);
      if (headingMatch) {
        currentSectionId = nextId(headingMatch[2]);
        currentSectionTitle = stripInlineMarkdown(headingMatch[2]);
        if (currentSectionTitle.toLowerCase().includes(q)) {
          hits.push({
            slug: doc.slug,
            pageTitle: doc.title,
            group: doc.group,
            sectionId: currentSectionId,
            sectionTitle: currentSectionTitle,
            snippet: currentSectionTitle,
            score: 85,
          });
          sectionHits += 1;
        }
        continue;
      }

      if (sectionHits >= 3) continue;
      const plain = stripInlineMarkdown(rawLine).replace(/^[-*>\d.|]+\s*/, '').trim();
      if (!plain || plain.length < 4) continue;
      const idx = plain.toLowerCase().indexOf(q);
      if (idx === -1) continue;

      const start = Math.max(0, idx - 28);
      const end = Math.min(plain.length, idx + q.length + 64);
      const snippet = `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`;
      hits.push({
        slug: doc.slug,
        pageTitle: doc.title,
        group: doc.group,
        sectionId: currentSectionId,
        sectionTitle: currentSectionTitle,
        snippet,
        score: 50,
      });
      sectionHits += 1;
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, 14);
}
