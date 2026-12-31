import * as React from 'react';
import { Check, Moon, Send, Sparkles, Sun } from 'lucide-react';
import {
  PALETTES,
  DEFAULT_PALETTE_ID,
  PALETTE_GROUPS,
  applyPaletteToDocument,
  getPaletteById,
  type PaletteGroupId,
  type TextureMode,
} from '../lib/palettes';
import { cn } from '../lib/utils';
import { Badge, Button, Input, Switch } from '../components/ui/coss';

export interface AppearancePanelProps {
  paletteId: string;
  theme: 'light' | 'dark';
  textureMode: TextureMode;
  onSelectPalette: (id: string) => void;
  onToggleTheme: (next: 'light' | 'dark') => void;
  onChangeTextureMode: (mode: TextureMode) => void;
}

interface DemoMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  time: string;
}

const INITIAL_DEMO_MESSAGES: readonly DemoMessage[] = [
  {
    id: 'm1',
    role: 'user',
    text: '帮我确认一下今晚的记忆压缩任务有没有排队？',
    time: '16:40',
  },
  {
    id: 'm2',
    role: 'assistant',
    text: '已检查队列：2 项记忆归档已完成，下一轮冷向量索引将在 23:00 自动执行。',
    time: '16:40',
  },
];

const DEMO_TABLE_ROWS = [
  { name: '记忆召回引擎', scope: 'qq:group:1042', latency: '3.2 ms', status: '运行中' },
  { name: '主动对话节律', scope: 'telegram:private:88', latency: '4.1 ms', status: '已启用' },
  { name: '知识库混合检索', scope: 'global', latency: '6.8 ms', status: '就绪' },
] as const;

export function AppearancePanel({
  paletteId,
  theme,
  textureMode,
  onSelectPalette,
  onToggleTheme,
  onChangeTextureMode,
}: AppearancePanelProps) {
  const [groupFilter, setGroupFilter] = React.useState<'all' | PaletteGroupId>('all');
  const [hoverId, setHoverId] = React.useState<string | null>(null);
  const [demoSwitch, setDemoSwitch] = React.useState(true);
  const [demoInput, setDemoInput] = React.useState('高对比正文与聚焦光环演示');
  const [demoChatDraft, setDemoChatDraft] = React.useState('');
  const [demoMessages, setDemoMessages] = React.useState<DemoMessage[]>([...INITIAL_DEMO_MESSAGES]);
  const controlId = React.useId();

  const activePalette = getPaletteById(hoverId ?? paletteId);

  const visiblePalettes = React.useMemo(
    () => (groupFilter === 'all' ? PALETTES : PALETTES.filter((item) => item.group === groupFilter)),
    [groupFilter],
  );

  // 页面在静止指针下挂载时不抢走已选主题。预览文案和 DOM 色板使用同一份状态。
  React.useLayoutEffect(() => {
    if (!hoverId || hoverId === paletteId) return;
    applyPaletteToDocument(hoverId, theme, false, true);
    return () => { applyPaletteToDocument(paletteId, theme, false, false); };
  }, [hoverId, paletteId, theme]);

  const sendDemoMessage = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = demoChatDraft.trim();
    if (!trimmed) return;
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    setDemoMessages((prev) => [
      ...prev.slice(-3),
      { id: `u-${Date.now()}`, role: 'user', text: trimmed, time: stamp },
      {
        id: `a-${Date.now() + 1}`,
        role: 'assistant',
        text: `已切换到「${activePalette.zhName}」，气泡、按钮与背景微纹理都会实时跟随。`,
        time: stamp,
      },
    ]);
    setDemoChatDraft('');
  };

  return (
    <div className="mx-auto max-w-6xl kenshio-view-enter space-y-6">
      {/* 顶部标题与模式分段控制（无装饰性眉标，直接进入内容） */}
      <div className="flex flex-col gap-4 border-b border-[var(--coss-border)] pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="space-y-1">
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--coss-text)]">
            外观与主题
          </h1>
          <p className="text-[13px] text-[var(--coss-muted)]">
            {PALETTES.length} 套主题，默认使用极简石墨。悬停预览，点击后保存在当前浏览器。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* 明暗模式分段器 */}
          <fieldset
            className="inline-flex items-center rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1"
          >
            <legend className="sr-only">外观模式</legend>
            {([
              { id: 'light', label: '亮色', icon: Sun },
              { id: 'dark', label: '暗黑', icon: Moon },
            ] as const).map(({ id, label, icon: Icon }) => (
              <label key={id}>
                <input
                  type="radio"
                  name={`${controlId}-theme`}
                  value={id}
                  checked={theme === id}
                  onChange={() => onToggleTheme(id)}
                  className="peer sr-only"
                />
                <span className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--coss-brand)]',
                  theme === id
                    ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)]'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}>
                  <Icon className="size-3.5" aria-hidden="true" />
                  {label}
                </span>
              </label>
            ))}
          </fieldset>

          {/* 背景微纹理强度分段器 */}
          <fieldset
            className="inline-flex items-center rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1"
          >
            <legend className="sr-only">背景微纹理强度</legend>
            {(
              [
                { id: 'off', label: '纯净底色' },
                { id: 'subtle', label: '柔和纹理' },
                { id: 'rich', label: '清晰纹理' },
              ] as const
            ).map((opt) => (
              <label key={opt.id}>
                <input
                  type="radio"
                  name={`${controlId}-texture`}
                  value={opt.id}
                  checked={textureMode === opt.id}
                  onChange={() => onChangeTextureMode(opt.id)}
                  className="peer sr-only"
                />
                <span className={cn(
                  'inline-block cursor-pointer rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--coss-brand)]',
                  textureMode === opt.id
                    ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)]'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}>
                  {opt.label}
                </span>
              </label>
            ))}
          </fieldset>
        </div>
      </div>

      {/* 主工作区：左侧精调色卡网格 + 右侧吸顶实时演示台 */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12 xl:items-start">
        {/* 左栏：色系筛选 + 精调色卡 */}
        <div className="space-y-4 xl:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="色系分组"
              className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)] p-1"
            >
              <button
                type="button"
                aria-pressed={groupFilter === 'all'}
                onClick={() => setGroupFilter('all')}
                className={cn(
                  'cursor-pointer rounded-lg px-2.5 py-1 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150',
                  groupFilter === 'all'
                    ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)]'
                    : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                )}
              >
                全部 {PALETTES.length} 套
              </button>
              {PALETTE_GROUPS.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  aria-pressed={groupFilter === group.id}
                  onClick={() => setGroupFilter(group.id)}
                  className={cn(
                    'cursor-pointer rounded-lg px-2.5 py-1 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150',
                    groupFilter === group.id
                      ? 'bg-[var(--coss-surface)] text-[var(--coss-brand-fg)] shadow-[var(--coss-shadow-xs)]'
                      : 'text-[var(--coss-muted)] hover:text-[var(--coss-text)]',
                  )}
                >
                  {group.label}
                </button>
              ))}
            </div>

            <span className="text-[13px] text-[var(--coss-muted)]">
              {hoverId && hoverId !== paletteId ? '预览' : '当前'}：{activePalette.zhName} · {textureMode === 'off' ? '纯净底色' : activePalette.textureLabel}
            </span>
          </div>

          <div className="kenshio-stagger grid grid-cols-1 gap-3 sm:grid-cols-2">
            {visiblePalettes.map((preset) => {
              const selected = preset.id === paletteId;
              const previewTokens = theme === 'dark' ? preset.dark : preset.light;
              const colors = preset.stops ?? [previewTokens.bg, previewTokens.brandSoft, previewTokens.brandBorder, previewTokens.brand, previewTokens.brandFg];
              return (
                <button
                  key={preset.id}
                  data-swatch={preset.id}
                  type="button"
                  onPointerMove={event => {
                    if (event.pointerType === 'mouse' && !event.buttons && hoverId !== preset.id) setHoverId(preset.id);
                  }}
                  onPointerLeave={() => setHoverId(current => current === preset.id ? null : current)}
                  onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setHoverId(preset.id); }}
                  onBlur={() => setHoverId(current => current === preset.id ? null : current)}
                  onClick={() => {
                    setHoverId(null);
                    onSelectPalette(preset.id);
                  }}
                  aria-pressed={selected}
                  className={cn(
                    'kenshio-swatch-card group flex cursor-pointer flex-col overflow-hidden rounded-[14px] border text-left',
                    selected
                      ? 'border-[var(--coss-brand)] bg-[var(--coss-surface)] ring-2 ring-[var(--coss-ring)]'
                      : 'border-[var(--coss-border)] bg-[var(--coss-surface)] hover:border-[var(--coss-brand-border)]',
                  )}
                >
                  {/* 彩色卡跟随当前明暗模式，依次展示画布、选区、描边、按钮和强调文字。 */}
                  <div
                    className="relative h-12 w-full shrink-0"
                    style={{
                      background: preset.stops
                        ? `linear-gradient(105deg, ${colors[0]} 0%, ${colors[1]} 28%, ${colors[2]} 55%, ${colors[3]} 80%, ${colors[4]} 100%)`
                        : `linear-gradient(110deg, ${colors[0]} 0 18%, ${colors[1]} 18% 38%, ${colors[2]} 38% 56%, ${colors[3]} 56% 82%, ${colors[4]} 82%)`,
                    }}
                  >
                    {selected && (
                      <span
                        className="absolute right-2.5 top-2.5 inline-flex size-5 items-center justify-center rounded-full shadow-xs"
                        style={{
                          backgroundColor: previewTokens.brand,
                          color: previewTokens.brandBtnFg,
                          boxShadow: preset.id === DEFAULT_PALETTE_ID ? undefined : `0 0 0 2px ${previewTokens.surface}`,
                        }}
                      >
                        <Check className="size-3" strokeWidth={2.6} />
                      </span>
                    )}
                  </div>

                  {/* 色卡信息：清晰排版 + 真实令牌色点 */}
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-semibold text-[var(--coss-text)]">
                          {preset.zhName}
                        </span>
                        {preset.surfaceStyle === 'glass' && (
                          <span className="shrink-0 rounded bg-[var(--coss-brand-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--coss-brand-fg)]">
                            轻玻璃
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[12px] text-[var(--coss-muted)]">
                        {preset.summary}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1" aria-hidden="true">
                      <span
                        className="size-3.5 rounded-full border border-black/10 dark:border-white/15"
                        style={{ backgroundColor: previewTokens.bg }}
                      />
                      <span
                        className="size-3.5 rounded-full border border-black/10 dark:border-white/15"
                        style={{ backgroundColor: previewTokens.brand }}
                      />
                      <span
                        className="size-3.5 rounded-full border border-black/10 dark:border-white/15"
                        style={{ backgroundColor: previewTokens.text }}
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* 右栏：吸顶实时组件演示台（自带当前背景微纹理） */}
        <div className="xl:sticky xl:top-4 xl:col-span-5">
          <div className="kenshio-preview-canvas rounded-[16px] border border-[var(--coss-border-strong)] p-4 shadow-[var(--coss-shadow-sm)] sm:p-5">
            <div className="space-y-4">
              {/* 演示台标题 */}
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-[15px] font-semibold tracking-tight text-[var(--coss-text)]">
                    实时组件预览
                  </h2>
                  <p className="text-[12px] text-[var(--coss-muted)]">
                    {activePalette.zhName}（{theme === 'dark' ? '暗黑' : '亮色'} · {textureMode === 'off' ? '纯净底色' : activePalette.textureLabel}）
                  </p>
                </div>
                <Badge variant="secondary" size="sm">
                  <Sparkles className="size-3" />
                  {hoverId && hoverId !== paletteId ? '预览中' : '已生效'}
                </Badge>
              </div>

              {/* 1. 按钮与交互控件 */}
              <div className="rounded-[12px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--coss-text)]">按钮与控件</span>
                  <div className="flex items-center gap-2">
                    <span className="text-[12px] text-[var(--coss-muted)]">实时联动</span>
                    <Switch checked={demoSwitch} onCheckedChange={setDemoSwitch} aria-label="演示开关" />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="brand" size="xs">
                    主要操作
                  </Button>
                  <Button variant="secondary" size="xs">
                    次要按钮
                  </Button>
                  <Button variant="outline" size="xs">
                    描边按钮
                  </Button>
                  <Badge variant="default" size="xs">
                    主色徽标
                  </Badge>
                </div>
              </div>

              {/* 2. 正文与输入框 */}
              <div className="rounded-[12px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-3.5 space-y-2.5">
                <div className="text-[13px] font-medium text-[var(--coss-text)]">正文与输入框</div>
                <p className="text-[13px] leading-relaxed text-[var(--coss-muted)]">
                  查看正文与背景的对比，点击输入框试试当前主题的焦点颜色。
                </p>
                <Input
                  inputSize="sm"
                  value={demoInput}
                  onChange={(e) => setDemoInput(e.target.value)}
                  placeholder="点击输入查看聚焦边框与光标颜色…"
                />
              </div>

              {/* 3. 数据表格 */}
              <div className="overflow-hidden rounded-[12px] border border-[var(--coss-border)] bg-[var(--coss-surface)]">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead>
                    <tr>
                      <th className="px-3 py-2 font-medium">模块</th>
                      <th className="px-3 py-2 font-medium">作用域</th>
                      <th className="px-3 py-2 text-right font-medium">耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {DEMO_TABLE_ROWS.map((row) => (
                      <tr key={row.name} className="last:border-b-0">
                        <td className="px-3 py-2 font-medium text-[var(--coss-text)]">{row.name}</td>
                        <td className="px-3 py-2 font-mono text-[var(--coss-muted)]">{row.scope}</td>
                        <td className="px-3 py-2 text-right font-mono text-[var(--coss-brand-fg)]">
                          {row.latency}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* 4. 聊天消息区（可真实发送消息体验气泡动效） */}
              <div className="rounded-[12px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-medium text-[var(--coss-text)]">聊天消息区</span>
                  <span className="text-[12px] text-[var(--coss-muted)]">可输入试发一条</span>
                </div>
                <div className="space-y-2.5">
                  {demoMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className={cn(
                        'kenshio-msg-in flex flex-col',
                        msg.role === 'user' ? 'items-end' : 'items-start',
                      )}
                    >
                      <div
                        className={cn(
                          'max-w-[88%] rounded-[12px] px-3 py-2 text-[12.5px] leading-relaxed',
                          msg.role === 'user'
                            ? 'rounded-br-[4px] bg-[var(--coss-chat-user-bg)] text-[var(--coss-chat-user-fg)]'
                            : 'rounded-bl-[4px] border border-[var(--coss-chat-ai-border)] bg-[var(--coss-surface-subtle)] text-[var(--coss-text)]',
                        )}
                      >
                        {msg.text}
                      </div>
                      <span className="mt-0.5 px-1 font-mono text-[11px] text-[var(--coss-muted)]">
                        {msg.time}
                      </span>
                    </div>
                  ))}
                </div>
                <form onSubmit={sendDemoMessage} className="flex items-center gap-2 pt-1">
                  <Input
                    inputSize="sm"
                    value={demoChatDraft}
                    onChange={(e) => setDemoChatDraft(e.target.value)}
                    placeholder="发一条演示消息试试…"
                    className="flex-1"
                  />
                  <Button type="submit" variant="brand" size="xs" aria-label="发送演示消息">
                    <Send className="size-3.5" />
                    发送
                  </Button>
                </form>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
