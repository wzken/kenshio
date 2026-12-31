import { MessageSquare, Plus, Save, Send, Trash2, Unplug } from 'lucide-react';
import { Button, Input, SchemaForm } from '../../components/ui/coss';
import { cn } from '../../lib/utils';
import type { PluginConfigSchema } from '../../types';
import { botSchema, labels, type Bot, type Platform } from './model';

const states: Record<string, string> = {
  disabled: '已停用', connected: '已连接', listening: '监听中，等待连接', connecting: '连接中',
  retrying: '正在重试', unavailable: '未连接', polling: '轮询在线', error: '连接异常', stopped: '已停止',
};

export function Status({ state }: { state: string }) {
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-[var(--coss-muted)]">
    <span className={cn('size-1.5 rounded-full',
      ['connected', 'polling'].includes(state) ? 'bg-emerald-500' : state === 'error' ? 'bg-rose-500'
        : ['listening', 'connecting', 'retrying'].includes(state) ? 'bg-amber-500' : 'bg-zinc-400')} />
    {states[state] ?? '状态未知'}
  </span>;
}

export const icons = { onebot: MessageSquare, telegram: Send };
export type Action = 'save' | 'remove' | 'test';
interface EditorProps {
  bot: Bot;
  live?: Bot;
  schema?: PluginConfigSchema;
  adding: boolean;
  dirty: boolean;
  stale: boolean;
  busy: Action | null;
  error: string;
  success: string;
  onPlatform: (platform: Platform) => void;
  onChange: (name: string, config: Bot['config']) => void;
  onInvalidJson: (invalid: boolean) => void;
  onReset: () => void;
  onAction: (action: Action) => void;
}

export function BotEditor({ bot, live, schema, adding, dirty, stale, busy, error, success, onPlatform, onChange, onInvalidJson, onReset, onAction }: EditorProps) {
  const { platform, name, config, id } = bot;
  const primary = id === 'default';
  const editable = schema && !busy && !stale;
  return <section className="min-w-0 px-4 sm:px-6">
    <header className="space-y-3 border-b border-[var(--coss-border)] py-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="min-w-0 break-all text-base font-semibold">{adding ? '添加机器人' : live?.name ?? name}</h2>
        {live && !adding && <Status state={live.state} />}
      </div>
      {adding ? <div role="group" aria-label="选择平台" className="flex flex-wrap gap-2">
        {(['onebot', 'telegram'] as const).map(value => {
          const Icon = icons[value];
          return <button key={value} disabled={!!busy} aria-pressed={platform === value} onClick={() => onPlatform(value)}
            className={cn('flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2.5 text-[13px] font-medium', platform === value
              ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]'
              : 'border-[var(--coss-border)] hover:bg-[var(--coss-surface-subtle)]')}>
            <Icon className="size-4" />{labels[value]}
          </button>;
        })}
      </div> : <p className="flex flex-wrap gap-x-3 gap-y-1 break-all text-xs text-[var(--coss-muted)]">
        <span>{labels[platform]} · {primary ? '默认实例' : id}</span>
        {live?.botUsername && <span>@{live.botUsername}</span>}
        {live?.botId && <span>ID {live.botId}</span>}
        {!!live?.lastPollAt && <span>最近轮询 {new Date(live.lastPollAt).toLocaleString('zh-CN', { hour12: false })}</span>}
      </p>}
      {!adding && live?.error && <p className="break-all text-xs text-red-700 dark:text-red-300">最近异常：{live.error}</p>}
      <p className="text-xs leading-relaxed text-[var(--coss-muted)]">
        {primary && adding && `首次接入使用默认实例「${name}」。`}
        {platform === 'onebot' ? '选择正向或反向连接即可启用，选择「未启用」可停用。' : '使用「启用 Telegram」开关启停轮询。'}保存后生效。
      </p>
    </header>
    {schema ? <fieldset disabled={!!busy} className="min-w-0 py-5">
      {!primary && <label className="mb-4 block space-y-1.5 text-[13px] font-medium">
        <span>机器人名称</span>
        <Input inputSize="sm" value={name} maxLength={48} placeholder="例如：客服助手" onChange={event => onChange(event.target.value, config)} />
      </label>}
      <SchemaForm schema={botSchema(schema, bot)} value={config} modelsData={{ endpoints: { endpoints: [] }, catalog: {}, overrides: {} }}
        onInvalidJson={onInvalidJson} onChange={next => onChange(name, next)} />
    </fieldset> : <p role="alert" className="py-5 text-sm">平台配置尚未加载，请刷新状态后重试。</p>}
    <footer className="sticky bottom-0 space-y-2 border-t border-[var(--coss-border)] bg-[var(--coss-surface)] py-3">
      {error && <p role="alert" className="break-all text-[13px] text-red-700 dark:text-red-300">{error}</p>}
      {success && <p role="status" className="break-all text-[13px] text-emerald-700 dark:text-emerald-400">{success}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!adding && !primary && <Button variant="ghost" className="text-red-700 dark:text-red-300" disabled={!!busy || stale} loading={busy === 'remove'} onClick={() => onAction('remove')}>
          <Trash2 className="size-3.5" />移除
        </Button>}
        {platform === 'telegram' && <Button variant="outline" disabled={!editable} loading={busy === 'test'} onClick={() => onAction('test')}>
          <Unplug className="size-3.5" />测试连通性
        </Button>}
        <div className="ml-auto flex items-center gap-2">
          {(adding || dirty) && <Button variant="ghost" disabled={!!busy} onClick={onReset}>{adding ? '取消' : '还原'}</Button>}
          <Button disabled={!editable || (!adding && !dirty)} loading={busy === 'save'} onClick={() => onAction('save')}>
            {adding ? <Plus className="size-4" /> : <Save className="size-3.5" />}{adding ? '添加机器人' : '保存修改'}
          </Button>
        </div>
      </div>
    </footer>
  </section>;
}
