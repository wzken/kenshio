import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import type { ApprovalDecisionResult, PendingApproval } from '../types';
import { ActionCardBlock, parseActionCard } from './ActionCardBlock';

function renderInline(line: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>()]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let part = 0;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const seg = match[0];
    const key = `${keyPrefix}-${part++}`;
    if (seg.startsWith('`') && seg.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          className="rounded-md bg-zinc-200/80 px-1.5 py-0.5 font-mono text-[12px] text-teal-800 dark:bg-zinc-800 dark:text-teal-300"
        >
          {seg.slice(1, -1)}
        </code>,
      );
    } else if (seg.startsWith('**') && seg.endsWith('**')) {
      nodes.push(
        <strong key={key} className="font-semibold text-zinc-950 dark:text-zinc-50">
          {seg.slice(2, -2)}
        </strong>,
      );
    } else if (seg.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(seg);
      if (linkMatch) {
        nodes.push(
          <a
            key={key}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-teal-700 underline decoration-teal-500/40 underline-offset-2 hover:text-teal-600 dark:text-teal-300"
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(seg);
      }
    } else {
      nodes.push(
        <a
          key={key}
          href={seg}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all text-teal-700 underline decoration-teal-500/40 underline-offset-2 hover:text-teal-600 dark:text-teal-300"
        >
          {seg}
        </a>,
      );
    }
    lastIndex = match.index + seg.length;
  }
  if (lastIndex < line.length) nodes.push(line.slice(lastIndex));
  return nodes;
}

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板权限被拒绝时保持静默 */
    }
  };
  return (
    <div className="my-2 overflow-hidden rounded-xl border border-zinc-800 bg-[#0b101d] text-zinc-100">
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/70 px-3 py-1.5 text-[12px] text-zinc-400">
        <span className="font-mono uppercase">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
        >
          {copied ? <Check className="size-3 text-teal-400" /> : <Copy className="size-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">{code}</pre>
    </div>
  );
}

export interface MarkdownTextProps {
  text: string;
  onPrompt?: (prompt: string) => void;
  onNavigate?: (route: string) => void;
  approvals?: PendingApproval[];
  decidingApprovalId?: string | null;
  onDecideApproval?: (requestId: string, allow: boolean) => Promise<ApprovalDecisionResult | undefined>;
  onRefreshApprovals?: () => void;
  actionsDisabled?: boolean;
}

export function MarkdownText({
  text,
  onPrompt,
  onNavigate,
  approvals,
  decidingApprovalId,
  onDecideApproval,
  onRefreshApprovals,
  actionsDisabled,
}: MarkdownTextProps) {
  const blocks = React.useMemo(() => {
    const out: Array<
      { type: 'text'; content: string } | { type: 'code'; lang: string; content: string }
    > = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n?([\s\S]*?)```/g;
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(text)) !== null) {
      if (match.index > last) out.push({ type: 'text', content: text.slice(last, match.index) });
      out.push({ type: 'code', lang: match[1] || '', content: match[2]!.replace(/\r?\n$/, '') });
      last = match.index + match[0].length;
    }
    if (last < text.length) out.push({ type: 'text', content: text.slice(last) });
    return out;
  }, [text]);

  return (
    <div className="space-y-1.5 text-[13px] leading-relaxed">
      {blocks.map((block, blockIndex) => {
        if (block.type === 'code') {
          if (block.lang === 'action-card' && parseActionCard(block.content)) {
            return (
              <ActionCardBlock
                key={`card-${blockIndex}`}
                raw={block.content}
                onPrompt={onPrompt}
                onNavigate={onNavigate}
                approvals={approvals}
                decidingApprovalId={decidingApprovalId}
                onDecideApproval={onDecideApproval}
                onRefreshApprovals={onRefreshApprovals}
                disabled={actionsDisabled}
              />
            );
          }
          return <CodeBlock key={`code-${blockIndex}`} lang={block.lang} code={block.content} />;
        }
        const lines = block.content.split('\n');
        return (
          <div key={`txt-${blockIndex}`} className="space-y-1">
            {lines.map((line, lineIndex) => {
              const key = `${blockIndex}-${lineIndex}`;
              if (!line.trim()) return <div key={key} className="h-1.5" />;
              const heading = /^(#{1,3})\s+(.+)$/.exec(line);
              if (heading) {
                return (
                  <p key={key} className="pt-1 text-[13px] font-semibold text-zinc-950 dark:text-zinc-50">
                    {renderInline(heading[2]!, key)}
                  </p>
                );
              }
              const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
              if (bullet) {
                return (
                  <div key={key} className="flex items-start gap-2 pl-1">
                    <span className="mt-2 size-1 shrink-0 rounded-full bg-teal-500" />
                    <span className="min-w-0 flex-1">{renderInline(bullet[1]!, key)}</span>
                  </div>
                );
              }
              const ordered = /^\s*(\d+)\.\s+(.+)$/.exec(line);
              if (ordered) {
                return (
                  <div key={key} className="flex items-start gap-1.5 pl-0.5">
                    <span className="shrink-0 font-mono text-[12px] font-semibold text-teal-700 dark:text-teal-300">
                      {ordered[1]}.
                    </span>
                    <span className="min-w-0 flex-1">{renderInline(ordered[2]!, key)}</span>
                  </div>
                );
              }
              return <p key={key}>{renderInline(line, key)}</p>;
            })}
          </div>
        );
      })}
    </div>
  );
}
