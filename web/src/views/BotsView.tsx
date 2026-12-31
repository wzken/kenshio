import * as React from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { Button } from '../components/ui/coss';
import { api, cn } from '../lib/utils';
import type { PluginItem } from '../types';
import { BotEditor, icons, Status, type Action } from './bots/BotEditor';
import { botKey, newBot, payload, resolveEditor, updateConfig, validateBot, type Bot, type Edit, type Platform } from './bots/model';

interface BotsViewProps {
  plugins: PluginItem[];
  onReloadPlugins: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}
interface TestResult { ok: boolean; botUsername?: string; firstName?: string; botId?: string; error?: string }
const message = (error: unknown) => error instanceof Error ? error.message : '请求失败，请稍后重试。';

export function BotsView({ plugins, onReloadPlugins, showToast }: BotsViewProps) {
  const [bots, setBots] = React.useState<Bot[]>();
  const [selected, setSelected] = React.useState('');
  const [creation, setCreation] = React.useState<Bot>();
  const [edit, setEdit] = React.useState<Edit>();
  const [invalidJson, setInvalidJson] = React.useState(false);
  const [resetKey, setResetKey] = React.useState(0);
  const [busy, setBusy] = React.useState<Action | null>(null);
  const [loadError, setLoadError] = React.useState('');
  const [error, setError] = React.useState('');
  const [success, setSuccess] = React.useState('');
  const request = React.useRef(0);
  const fetching = React.useRef(false);
  const refresh = React.useCallback(async () => {
    const ticket = ++request.current;
    fetching.current = true;
    try {
      const result = await api<{ bots: Bot[] }>('GET', '/api/bots');
      if (ticket !== request.current) return;
      if (!Array.isArray(result.bots)) throw new Error('机器人列表格式错误。');
      setBots(result.bots);
      setLoadError('');
    } catch (err) {
      if (ticket === request.current) setLoadError(`状态刷新失败：${message(err)}`);
    } finally {
      if (ticket === request.current) fetching.current = false;
    }
  }, []);
  React.useEffect(() => {
    void refresh();
    const poll = () => { if (!document.hidden && !fetching.current) void refresh(); };
    const timer = window.setInterval(poll, 5000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      ++request.current;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [refresh]);

  const { instances, adding, live, bot, stale } = resolveEditor(bots ?? [], selected, creation, edit);
  const dirty = !!edit || invalidJson;
  const plugin = plugins.find(item => item.id === `adapter-${bot?.platform}`);
  const schema = plugin?.configHidden ? undefined : plugin?.schema;

  function reset(key: string, next?: Bot) {
    setSelected(key);
    setCreation(next);
    setEdit(undefined);
    setInvalidJson(false);
    setResetKey(value => value + 1);
    setError('');
    setSuccess('');
  }
  function canLeave() {
    return !busy && (!dirty || window.confirm('当前机器人有未保存的修改，确定放弃吗？'));
  }
  function add(platform: Platform) {
    if (!bots || !canLeave()) return;
    try { reset(selected, newBot(bots, platform)); } catch (err) { setError(message(err)); }
  }
  function change(name: string, config: Bot['config']) {
    if (!bot) return;
    const base = edit?.base ?? bot;
    if (adding) setCreation(base);
    else setSelected(botKey(base));
    const draft = { ...base, name, config: updateConfig(base, config) };
    setEdit(name === base.name && JSON.stringify(draft.config) === JSON.stringify(base.config) ? undefined : { base, draft });
    setError('');
    setSuccess('');
  }
  async function act(action: Action) {
    if (!bot || busy || stale) return;
    const { platform, id, revision, config } = bot;
    if (action === 'remove' && (adding || id === 'default' || !window.confirm(`确定移除「${live?.name ?? bot.name}」？连接将停止，配置及未保存的修改将被舍弃。`))) return;
    if (action !== 'remove' && invalidJson) return setError('请先修正高级设置中的 JSON 格式。');
    if (action === 'save') {
      if (!schema) return;
      const reason = validateBot(bot, schema);
      if (reason) return setError(reason);
    }
    setBusy(action);
    setError('');
    setSuccess('');
    try {
      if (action === 'test') {
        if (platform !== 'telegram' || !String(config.botToken ?? '').trim()) return setError('请填写机器人令牌。');
        const result = await api<TestResult>('POST', '/api/bots/test', { platform, id, config });
        if (!result.ok) return setError(`连通性测试失败：${result.error || '请检查令牌和网络。'}`);
        const who = result.botUsername ? `@${result.botUsername}` : result.firstName || 'Telegram Bot';
        setSuccess(`连接成功：${who}${result.botId ? `（ID ${result.botId}）` : ''}`);
        return;
      }
      if (action === 'remove') await api('DELETE', '/api/bots', { platform, id, revision });
      else await api('POST', '/api/bots', payload(bot));
      reset(action === 'remove' ? '' : botKey(bot));
      setBots(undefined);
      showToast(action === 'remove' ? '机器人已移除' : '机器人配置已保存', 'success');
      await refresh();
      void onReloadPlugins().catch(() => showToast('插件状态刷新失败，请稍后刷新。', 'error'));
    } catch (err) {
      setError(`${action === 'test' ? '测试' : action === 'remove' ? '移除' : '保存'}失败：${message(err)}`);
    } finally {
      setBusy(null);
    }
  }

  return <div data-config-dirty={dirty} className="mx-auto max-w-6xl space-y-4 pb-20 tabular-nums text-[var(--coss-text)]">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold tracking-tight">机器人</h1>
      <Button variant="outline" disabled={!!busy} onClick={() => {
        void refresh();
        void onReloadPlugins().catch(() => showToast('插件状态刷新失败，请稍后重试。', 'error'));
      }}><RefreshCw className="size-3.5" />刷新状态</Button>
    </header>
    {loadError && <p role="alert" className="break-all text-sm text-red-700 dark:text-red-300">{loadError}</p>}
    {!bots && !loadError && <p role="status" className="text-sm text-[var(--coss-muted)]">正在读取机器人…</p>}
    {bots && <div className="grid min-w-0 rounded-2xl border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-sm md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="min-w-0 border-b border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/60 p-3 md:rounded-l-2xl md:border-r md:border-b-0">
        <div className="flex items-center justify-between gap-1 px-1 pb-2">
          <h2 className="text-xs font-medium text-[var(--coss-muted)]">我的机器人 · {instances.length}</h2>
          <Button size="xs" variant="ghost" disabled={!!busy || adding} onClick={() => add(bot?.platform ?? 'onebot')}><Plus className="size-3.5" />添加</Button>
        </div>
        <nav aria-label="机器人列表" className="flex gap-1 overflow-x-auto p-px md:sticky md:top-3 md:max-h-[70vh] md:flex-col md:overflow-y-auto">
          {instances.map(item => {
            const Icon = icons[item.platform];
            const active = !adding && bot && botKey(item) === botKey(bot);
            return <button key={botKey(item)} disabled={!!busy} aria-pressed={active} onClick={() => {
              if (!active && canLeave()) reset(botKey(item));
            }} className={cn('flex w-52 shrink-0 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left md:w-full', active
              ? 'border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]'
              : 'border-transparent hover:bg-[var(--coss-surface)]')}>
              <Icon className="size-4 shrink-0" />
              <span className="flex min-w-0 flex-col gap-1">
                <span className="truncate text-sm font-medium" title={item.name}>{item.name}</span>
                <span className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--coss-muted)]">{item.platform === 'onebot' ? 'QQ' : 'Telegram'} <Status state={item.state} /></span>
              </span>
            </button>;
          })}
        </nav>
        {!instances.length && <p className="px-1 text-xs leading-relaxed text-[var(--coss-muted)]">暂无机器人，选择平台开始配置。</p>}
      </aside>
      {bot ? <BotEditor key={`${botKey(bot)}:${resetKey}`} bot={bot} live={live} schema={schema} adding={adding}
        dirty={dirty} stale={stale} busy={busy} error={stale ? '此实例已被修改或移除，请还原或取消后重新编辑。' : error} success={stale ? '' : success}
        onPlatform={platform => { if (platform !== bot.platform) add(platform); }} onChange={change}
        onInvalidJson={invalid => {
          if (invalid && !edit) {
            setEdit({ base: bot, draft: bot });
            if (adding) setCreation(bot);
          }
          setInvalidJson(invalid);
          setSuccess('');
        }}
        onReset={() => { if (canLeave()) reset(selected); }} onAction={action => void act(action)} />
        : <p className="p-5 text-sm text-[var(--coss-muted)]">{error || '暂无可用的平台配置。'}</p>}
    </div>}
  </div>;
}
