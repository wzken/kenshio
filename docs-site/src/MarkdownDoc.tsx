import { useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { createHeadingIdGenerator, docHref, type DocPage } from './docs';

interface MarkdownDocProps {
  page: DocPage;
  onNavigate: (slug: string, sectionId?: string) => void;
}

type Alignment = 'left' | 'center' | 'right';

interface ListItem {
  text: string;
  children: string[];
}

type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string; id?: string }
  | { type: 'paragraph'; text: string }
  | { type: 'code'; lang: string; content: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'table'; headers: string[]; aligns: Alignment[]; rows: string[][] }
  | { type: 'hr' };

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function parseAlignments(separatorLine: string): Alignment[] | null {
  const cells = splitTableCells(separatorLine);
  if (cells.length === 0) return null;
  const aligns: Alignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  const nextId = createHeadingIdGenerator();
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      const text = headingMatch[2];
      const id = level === 2 || level === 3 ? nextId(text) : undefined;
      blocks.push({ type: 'heading', level, text, id });
      i += 1;
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].includes('|')
    ) {
      const aligns = parseAlignments(lines[i + 1]);
      if (aligns) {
        const headers = splitTableCells(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(splitTableCells(lines[i]));
          i += 1;
        }
        blocks.push({ type: 'table', headers, aligns, rows });
        continue;
      }
    }

    // Blockquote / Callout
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered or ordered list
    const ulMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    const olMatch = /^(\d+)\.\s+(.+)$/.exec(trimmed);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const start = olMatch ? Number(olMatch[1]) : 1;
      const items: ListItem[] = [];
      const itemPattern = ordered ? /^(\d+)\.\s+(.+)$/ : /^[-*]\s+(.+)$/;
      while (i < lines.length) {
        const current = items.length === 0 ? trimmed : lines[i];
        const m = itemPattern.exec(current);
        if (m) {
          items.push({ text: ordered ? m[2] : m[1], children: [] });
          i += 1;
          continue;
        }
        // Indented nested bullet item
        const subBullet = /^\s{2,}[-*]\s+(.+)$/.exec(current);
        if (subBullet && items.length > 0) {
          items[items.length - 1].children.push(subBullet[1]);
          i += 1;
          continue;
        }
        // Continuation indented line
        if (/^\s{2,}\S/.test(current) && items.length > 0) {
          const last = items[items.length - 1];
          if (last.children.length > 0) {
            last.children[last.children.length - 1] = `${last.children[last.children.length - 1]} ${current.trim()}`;
          } else {
            last.text = `${last.text} ${current.trim()}`;
          }
          i += 1;
          continue;
        }
        break;
      }
      blocks.push({ type: 'list', ordered, start, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (
        !curTrim ||
        (paraLines.length > 0 && /^```/.test(curTrim)) ||
        /^#{1,4}\s+/.test(cur) ||
        /^---+$/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^[-*]\s+\S/.test(curTrim) ||
        /^\d+\.\s+\S/.test(curTrim)
      ) {
        break;
      }
      paraLines.push(curTrim);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return blocks;
}

function renderInline(
  text: string,
  props: MarkdownDocProps,
  keyPrefix = 'in',
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`|\*\*\[([^\]]+)\]\(([^)]+)\)\*\*|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (match[2] && match[3]) {
      // **[label](href)**
      nodes.push(
        <strong key={key}>
          {renderLink(match[2], match[3], props, `${key}-a`)}
        </strong>,
      );
    } else if (match[4] && match[5]) {
      // [label](href)
      nodes.push(renderLink(match[4], match[5], props, key));
    } else if (match[6]) {
      nodes.push(
        <strong key={key}>
          {renderInline(match[6], props, `${key}-b`)}
        </strong>,
      );
    } else if (match[7]) {
      nodes.push(
        <em key={key}>{renderInline(match[7], props, `${key}-i`)}</em>,
      );
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderLink(
  label: string,
  dest: string,
  { page, onNavigate }: MarkdownDocProps,
  key: string,
): ReactNode {
  const href = docHref(page, dest);
  if (!href) return label;
  if (href.startsWith('#')) {
    const raw = href.slice(1);
    const [slug, sectionId] = raw.split('/');
    return (
      <a
        key={key}
        href={href}
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onNavigate(slug, sectionId && decodeURIComponent(sectionId));
        }}
      >
        {label}
      </a>
    );
  }

  const isExternal = /^https?:\/\//i.test(href);
  return (
    <a
      key={key}
      href={href}
      target={isExternal ? '_blank' : undefined}
      rel={isExternal ? 'noreferrer noopener' : undefined}
    >
      {label}
    </a>
  );
}

function CodeBlock({ lang, content }: { lang: string; content: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="docs-code-block">
      <div className="docs-code-header">
        <span>{lang}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 text-[13px] text-[var(--docs-muted)] hover:text-[var(--docs-text)] hover:bg-[var(--docs-subtle)] docs-transition-colors cursor-pointer"
          aria-label="复制代码"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-[var(--docs-accent)]" />
              <span className="text-[var(--docs-accent)]">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="docs-code-pre">
        <code>{content}</code>
      </pre>
    </div>
  );
}

export function MarkdownDoc(props: MarkdownDocProps) {
  const { page, onNavigate } = props;
  const blocks = parseBlocks(page.markdown);

  return (
    <article className="docs-prose">
      {blocks.map((block, index) => {
        const key = `b-${index}`;
        switch (block.type) {
          case 'heading': {
            const inner = renderInline(block.text, props, key);
            if (block.level === 1) return <h1 key={key}>{inner}</h1>;
            if (block.level === 2) {
              return (
                <h2 key={key} id={block.id}>
                  {inner}
                  {block.id && (
                    <a
                      href={`#${page.slug}/${block.id}`}
                      className="docs-heading-anchor"
                      aria-label="章节链接"
                      onClick={(e) => {
                        e.preventDefault();
                        onNavigate(page.slug, block.id);
                      }}
                    >
                      #
                    </a>
                  )}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={key} id={block.id}>
                  {inner}
                  {block.id && (
                    <a
                      href={`#${page.slug}/${block.id}`}
                      className="docs-heading-anchor"
                      aria-label="小节链接"
                      onClick={(e) => {
                        e.preventDefault();
                        onNavigate(page.slug, block.id);
                      }}
                    >
                      #
                    </a>
                  )}
                </h3>
              );
            }
            return <h4 key={key}>{inner}</h4>;
          }
          case 'paragraph':
            return <p key={key}>{renderInline(block.text, props, key)}</p>;
          case 'code':
            return <CodeBlock key={key} lang={block.lang} content={block.content} />;
          case 'blockquote':
            return (
              <blockquote key={key} className="docs-callout">
                {block.lines.map((line, lineIdx) => (
                  <p key={`${key}-q-${lineIdx}`}>
                    {renderInline(line, props, `${key}-q-${lineIdx}`)}
                  </p>
                ))}
              </blockquote>
            );
          case 'list': {
            if (block.ordered) {
              return (
                <ol key={key} start={block.start > 1 ? block.start : undefined}>
                  {block.items.map((item, itemIdx) => (
                    <li key={`${key}-li-${itemIdx}`}>
                      {renderInline(item.text, props, `${key}-li-${itemIdx}`)}
                      {item.children.length > 0 && (
                        <ul>
                          {item.children.map((child, childIdx) => (
                            <li key={`${key}-li-${itemIdx}-c-${childIdx}`}>
                              {renderInline(child, props, `${key}-li-${itemIdx}-c-${childIdx}`)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ol>
              );
            }
            return (
              <ul key={key}>
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>
                    {renderInline(item.text, props, `${key}-li-${itemIdx}`)}
                    {item.children.length > 0 && (
                      <ul>
                        {item.children.map((child, childIdx) => (
                          <li key={`${key}-li-${itemIdx}-c-${childIdx}`}>
                            {renderInline(child, props, `${key}-li-${itemIdx}-c-${childIdx}`)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            );
          }
          case 'table':
            return (
              <div key={key} className="docs-table-wrap">
                <table className="docs-table">
                  <thead>
                    <tr>
                      {block.headers.map((header, colIdx) => (
                        <th
                          key={`${key}-th-${colIdx}`}
                          style={{ textAlign: block.aligns[colIdx] ?? 'left' }}
                        >
                          {renderInline(header, props, `${key}-th-${colIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rowIdx) => (
                      <tr key={`${key}-tr-${rowIdx}`}>
                        {block.headers.map((_, colIdx) => (
                          <td
                            key={`${key}-td-${rowIdx}-${colIdx}`}
                            style={{ textAlign: block.aligns[colIdx] ?? 'left' }}
                          >
                            {renderInline(row[colIdx] ?? '', props, `${key}-td-${rowIdx}-${colIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'hr':
            return <hr key={key} />;
          default:
            return null;
        }
      })}
    </article>
  );
}
