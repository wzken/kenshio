import * as React from 'react';
import { Search, Server } from 'lucide-react';
import { Input, Modal } from '../../components/ui/coss';
import { PROVIDER_TEMPLATE_GROUPS, templatesInGroup } from './providerTemplates';
import type { ProviderTemplate } from './types';

export interface ProviderSourceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (template: ProviderTemplate) => void;
}

/**
 * 新增提供商源：模板选择对话框（分组 + 搜索 + 卡片）。
 * 选中模板只会生成一份未保存草稿，密钥等信息仍需在右栏填写并保存。
 */
export function ProviderSourceDialog({ open, onOpenChange, onPick }: ProviderSourceDialogProps) {
  const [query, setQuery] = React.useState('');

  React.useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const normalized = query.trim().toLowerCase();
  const groups = React.useMemo(
    () =>
      PROVIDER_TEMPLATE_GROUPS.map((group) => ({
        group,
        templates: templatesInGroup(group).filter((template) => {
          if (!normalized) return true;
          return (
            template.label.toLowerCase().includes(normalized) ||
            template.hint.toLowerCase().includes(normalized) ||
            template.baseUrl.toLowerCase().includes(normalized) ||
            template.protocol.includes(normalized)
          );
        }),
      })).filter((entry) => entry.templates.length > 0),
    [normalized],
  );

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新增提供商源"
      description="先选择服务模板，再在右侧填写密钥并保存；模板只预填协议与接口地址"
      size="lg"
    >
      <div className="space-y-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索服务名称、地址或协议…"
            className="pl-8"
            aria-label="搜索提供商模板"
          />
        </div>

        {groups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 px-4 py-8 text-center text-[13px] text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
            没有匹配的模板，请换个关键词；也可以选择下方的「自定义 OpenAI 兼容服务」
          </div>
        ) : (
          groups.map(({ group, templates }) => (
            <section key={group} className="space-y-2">
              <div className="flex items-center gap-2">
                <h3 className="text-[13px] font-semibold text-zinc-700 dark:text-zinc-200">{group}</h3>
                <span className="text-[12px] text-zinc-400">{templates.length} 个</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {templates.map((template) => (
                  <button
                    key={template.key}
                    type="button"
                    onClick={() => {
                      onPick(template);
                      onOpenChange(false);
                    }}
                    className="flex items-start gap-2.5 rounded-xl border border-zinc-200/90 bg-white px-3 py-2.5 text-left transition-[background-color,border-color,color,box-shadow,opacity,transform] hover:border-zinc-400 hover:shadow-[0_2px_8px_rgba(9,9,11,0.06)] dark:border-zinc-800 dark:bg-zinc-900/70 dark:hover:border-zinc-600 cursor-pointer"
                  >
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-200/80 bg-zinc-50 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                      <Server className="size-4" />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                        {template.label}
                      </span>
                      <span className="mt-0.5 block truncate text-[12px] text-zinc-500 dark:text-zinc-400">
                        {template.hint}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-[12px] text-zinc-400">
                        {template.baseUrl}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </Modal>
  );
}
