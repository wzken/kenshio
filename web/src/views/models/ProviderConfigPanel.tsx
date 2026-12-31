import * as React from 'react';
import { ChevronRight, KeyRound, Radar, Save, Trash2, Undo2 } from 'lucide-react';
import {
  Badge,
  Button,
  Input,
  PasswordInput,
  Select,
  Switch,
  Textarea,
} from '../../components/ui/coss';
import { PROTOCOL_OPTIONS } from './format';
import type { SourceDraft } from './types';

export interface ProviderConfigPanelProps {
  draft: SourceDraft;
  dirty: boolean;
  saving: boolean;
  probing: boolean;
  deleting: boolean;
  onChange: (patch: Partial<SourceDraft>) => void;
  onSave: () => void;
  onProbe: () => void;
  onDelete: () => void;
  onDiscard: () => void;
}

/**
 * 右栏连接配置：主区域只有显示名称 / 接口地址 / API Key，配一个「探测模型」主行动。
 * 协议、来源 ID、请求头折叠进无边框的「高级设置」，能力覆盖留给「模型库」。
 */
export function ProviderConfigPanel({
  draft,
  dirty,
  saving,
  probing,
  deleting,
  onChange,
  onSave,
  onProbe,
  onDelete,
  onDiscard,
}: ProviderConfigPanelProps) {
  const protocolOptions = React.useMemo(() => {
    if (draft.protocol === 'builtin') {
      return [{ value: 'builtin', label: 'builtin（内置服务，不可新建）' }, ...PROTOCOL_OPTIONS];
    }
    return PROTOCOL_OPTIONS;
  }, [draft.protocol]);

  const title = draft.label.trim() || draft.id.trim() || '新建来源';
  const canProbe = !draft.headersError && draft.protocol !== 'builtin';

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="break-all text-[16px] font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
              {title}
            </h2>
            <span className="font-mono text-[12px] text-zinc-400">{draft.protocol}</span>
            {draft.isNew && (
              <Badge variant="warning" size="xs">
                未保存
              </Badge>
            )}
            {dirty && !draft.isNew && (
              <Badge variant="info" size="xs">
                有改动
              </Badge>
            )}
          </div>
          {(draft.isNew || dirty) && (
            <p className="text-[12.5px] text-zinc-500 dark:text-zinc-400">
              {draft.isNew
                ? '核对模板地址，按需填写密钥。探测只预览，不会自动加入模型。'
                : '保存后新配置立即生效，探测失败也会保留。'}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-500">{draft.enabled ? '来源已启用' : '来源已停用'}</span>
          <Switch
            checked={draft.enabled}
            onCheckedChange={(checked) => onChange({ enabled: checked })}
            aria-label={draft.enabled ? '停用该来源' : '启用该来源'}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <label className="text-[12.5px] font-medium text-zinc-600 dark:text-zinc-300">
            显示名称（可选）
          </label>
          <Input
            inputSize="sm"
            aria-label="显示名称（可选）"
            value={draft.label}
            onChange={(event) => onChange({ label: event.target.value })}
            placeholder="例如 OpenAI 官方"
          />
        </div>
        <div className="space-y-1.5">
          <label className="text-[12.5px] font-medium text-zinc-600 dark:text-zinc-300">
            接口地址
          </label>
          <Input
            inputSize="sm"
            aria-label="接口地址"
            value={draft.baseUrl}
            onChange={(event) => onChange({ baseUrl: event.target.value })}
            placeholder="https://api.openai.com/v1"
            className="font-mono"
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-zinc-600 dark:text-zinc-300">
            <KeyRound className="size-3.5" />
            接口密钥
          </label>
          <div className="flex items-center gap-2">
            {draft.keyAlreadySet && !draft.clearApiKey && (
              <span className="text-[12px] text-zinc-400">已保存，不会回显</span>
            )}
            {draft.keyAlreadySet && (
              <button
                type="button"
                onClick={() => onChange({ clearApiKey: !draft.clearApiKey, apiKey: '' })}
                className="cursor-pointer text-[12px] text-zinc-400 underline-offset-2 hover:text-rose-600 hover:underline dark:hover:text-rose-400"
              >
                {draft.clearApiKey ? '撤销清除' : '清除已保存密钥'}
              </button>
            )}
          </div>
        </div>
        <PasswordInput
          inputSize="sm"
          aria-label="接口密钥"
          value={draft.apiKey}
          onChange={(event) => onChange({ apiKey: event.target.value })}
          placeholder={
            draft.keyAlreadySet && !draft.clearApiKey
              ? '留空保持不变；输入新密钥可替换'
              : '本地模型可留空，云端服务填写 sk-...'
          }
          className="font-mono"
          disabled={draft.clearApiKey}
        />
        {draft.clearApiKey && (
          <p className="text-[12px] text-amber-600 dark:text-amber-400">
            保存后会清空该来源的密钥，请确认后再保存
          </p>
        )}
      </div>

      <details className="group border-t border-black/[0.07] pt-3 dark:border-white/[0.07]">
        <summary className="flex cursor-pointer select-none items-center gap-1.5 text-[12.5px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100">
          <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
          高级设置
          {draft.headersText.trim() && <span className="text-[12px] text-zinc-400">· 已填请求头</span>}
        </summary>
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">接口协议</label>
              <Select
                selectSize="sm"
                value={draft.protocol}
                onChange={(event) =>
                  onChange({ protocol: event.target.value as SourceDraft['protocol'] })
                }
                options={protocolOptions}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
                来源 ID（模型前缀）
              </label>
              <Input
                inputSize="sm"
                value={draft.id}
                onChange={(event) => onChange({ id: event.target.value })}
                placeholder="如 openai / deepseek / ollama"
                className="font-mono"
              />
              {!draft.isNew && draft.id.trim() !== draft.originId && (
                <p className="text-[12px] leading-relaxed text-amber-600 dark:text-amber-400">
                  改 ID 会同步更新该来源下的模型与路由引用
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-[12px] leading-relaxed text-zinc-400">
              可选 JSON，例如 OpenRouter 需要的 HTTP-Referer / X-Title。敏感请求头只显示占位符，
              保存时表示保留原值。
            </p>
            <Textarea
              rows={3}
              value={draft.headersText}
              onChange={(event) => onChange({ headersText: event.target.value })}
              placeholder={'{\n  "X-Custom-Header": "value"\n}'}
              className="min-h-[76px] font-mono text-[12.5px]"
              aria-label="自定义请求头 JSON"
            />
            {draft.headersError && (
              <p className="text-[12px] text-rose-600 dark:text-rose-400">{draft.headersError}</p>
            )}
          </div>
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.07] pt-3 dark:border-white/[0.07]">
        <div className="flex flex-wrap items-center gap-2">
          {!draft.isNew && (
            <Button
              variant="ghost"
              size="xs"
              className="text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/40"
              loading={deleting}
              onClick={onDelete}
            >
              <Trash2 className="size-3.5" />
              删除来源
            </Button>
          )}
          {dirty && (
            <Button variant="ghost" size="xs" onClick={onDiscard} disabled={saving}>
              <Undo2 className="size-3.5" />
              撤销
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            loading={saving && !probing}
            disabled={!dirty || Boolean(draft.headersError)}
            onClick={onSave}
          >
            <Save className="size-3.5" />
            {dirty ? '仅保存' : '已保存'}
          </Button>
          <Button
            variant="brand"
            size="sm"
            loading={probing}
            disabled={!canProbe || saving}
            onClick={onProbe}
            title={draft.protocol === 'builtin' ? '内置来源不支持探测' : '拉取上游模型候选，不会自动写入模型库'}
          >
            <Radar className="size-3.5" />
            {dirty || draft.isNew ? '保存并探测' : '探测模型'}
          </Button>
        </div>
      </div>
    </section>
  );
}
