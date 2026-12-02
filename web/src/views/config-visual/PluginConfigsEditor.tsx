import * as React from 'react';
import { ChevronDown, ChevronRight, Plus, Search, Trash2 } from 'lucide-react';
import { Badge, Button, Card, CardContent, CardHeader, EmptyState, Input, SchemaForm, Select, Switch } from '../../components/ui/coss';
import type { ModelsPayload, PluginItem } from '../../types';

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function numeric(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function CustomKeyValueEditor({
  config,
  onChange,
}: {
  config: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}): React.JSX.Element {
  const [newKey, setNewKey] = React.useState('');
  const [newType, setNewType] = React.useState<'string' | 'number' | 'boolean' | 'json'>('string');
  const entries = Object.entries(config);

  const addField = () => {
    const key = newKey.trim();
    if (!key || Object.prototype.hasOwnProperty.call(config, key)) return;
    const defaultValue = newType === 'boolean' ? false : newType === 'number' ? 0 : newType === 'json' ? [] : '';
    onChange({ ...config, [key]: defaultValue });
    setNewKey('');
  };

  return (
    <div className="space-y-3">
      {entries.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-200 px-3 py-4 text-center text-[13px] text-zinc-400 dark:border-zinc-800">
          暂无自定义参数，可在下方新增。
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {entries.map(([key, current]) => {
            const complex = current !== null && typeof current === 'object';
            return (
              <div key={key} className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="truncate font-mono text-[13px] font-medium text-zinc-700 dark:text-zinc-300">
                    {key}{complex ? <span className="ml-1 text-[11px] text-zinc-400">(JSON)</span> : null}
                  </span>
                  <button
                    type="button"
                    className="text-zinc-400 hover:text-red-600"
                    onClick={() => {
                      const next = { ...config };
                      delete next[key];
                      onChange(next);
                    }}
                    title="删除字段"
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
                {typeof current === 'boolean' ? (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/50 px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-950/40">
                    <span className="text-[13px] font-medium text-zinc-800 dark:text-zinc-200">启用</span>
                    <Switch checked={current} onCheckedChange={(checked) => onChange({ ...config, [key]: checked })} />
                  </div>
                ) : complex ? (
                  <Input
                    inputSize="sm"
                    key={`${key}-${JSON.stringify(current)}`}
                    defaultValue={JSON.stringify(current)}
                    onBlur={(event) => {
                      try {
                        const parsed: unknown = JSON.parse(event.target.value);
                        onChange({ ...config, [key]: parsed });
                      } catch {
                        /* 保留上一次有效值 */
                      }
                    }}
                    className="font-mono"
                  />
                ) : typeof current === 'number' ? (
                  <Input
                    type="number"
                    inputSize="sm"
                    value={current}
                    onChange={(event) => onChange({ ...config, [key]: numeric(event.target.value, 0) })}
                    className="font-mono"
                  />
                ) : (
                  <Input
                    inputSize="sm"
                    value={current == null ? '' : String(current)}
                    onChange={(event) => onChange({ ...config, [key]: event.target.value })}
                    className="font-mono"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Input
          inputSize="sm"
          value={newKey}
          onChange={(event) => setNewKey(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              addField();
            }
          }}
          placeholder="新增参数名"
          className="w-44 font-mono"
        />
        <Select
          selectSize="sm"
          wrapperClassName="w-28"
          value={newType}
          onChange={(event) => setNewType(event.target.value as 'string' | 'number' | 'boolean' | 'json')}
          options={[
            { value: 'string', label: '文本' },
            { value: 'number', label: '数值' },
            { value: 'boolean', label: '开关' },
            { value: 'json', label: 'JSON' },
          ]}
        />
        <Button variant="outline" size="xs" onClick={addField} disabled={!newKey.trim()}>
          <Plus className="size-3" /> 添加
        </Button>
      </div>
    </div>
  );
}

export function PluginConfigsEditor({
  data,
  plugins,
  modelsData,
  onChange,
  showToast,
}: {
  data: Record<string, unknown>;
  plugins: PluginItem[];
  modelsData: ModelsPayload;
  onChange: (next: Record<string, unknown>) => void;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}): React.JSX.Element {
  const [search, setSearch] = React.useState('');
  const [selectedAddKey, setSelectedAddKey] = React.useState('');
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  const existingKeys = Object.keys(data);
  const pluginLookup = React.useMemo(() => {
    const map = new Map<string, PluginItem>();
    for (const plugin of plugins) {
      if (plugin.id) map.set(plugin.id, plugin);
      if (plugin.name) map.set(plugin.name, plugin);
    }
    return map;
  }, [plugins]);
  const available = React.useMemo(
    () => plugins.filter((plugin) => {
      const key = plugin.id || plugin.name;
      return key && !Object.prototype.hasOwnProperty.call(data, key) && !Object.prototype.hasOwnProperty.call(data, plugin.name);
    }),
    [plugins, data],
  );

  React.useEffect(() => {
    if (available.length === 0) setSelectedAddKey('');
    else if (!available.some((plugin) => (plugin.id || plugin.name) === selectedAddKey)) {
      setSelectedAddKey(available[0].id || available[0].name);
    }
  }, [available, selectedAddKey]);

  const updateEntry = (key: string, patch: { enabled?: boolean; config?: Record<string, unknown> }) => {
    const previous = isPlainObj(data[key]) ? data[key] : {};
    onChange({ ...data, [key]: { ...previous, ...patch } });
  };

  const filtered = existingKeys.filter((key) => {
    const term = search.trim().toLowerCase();
    if (!term) return true;
    return key.toLowerCase().includes(term) || (pluginLookup.get(key)?.schema?.title ?? '').toLowerCase().includes(term);
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-200/80 bg-zinc-50/60 p-3 lg:flex-row lg:items-center lg:justify-between dark:border-zinc-800 dark:bg-zinc-950/40">
        <div className="relative max-w-xs flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
          <Input inputSize="sm" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索插件名称" className="pl-8" />
        </div>
        {available.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <Select
              selectSize="sm"
              wrapperClassName="w-60"
              value={selectedAddKey}
              onChange={(event) => setSelectedAddKey(event.target.value)}
              options={available.map((plugin) => {
                const key = plugin.id || plugin.name;
                return { value: key, label: `${plugin.schema?.title || plugin.name} (${key})` };
              })}
            />
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                const target = available.find((plugin) => (plugin.id || plugin.name) === selectedAddKey);
                if (!target) return;
                const key = target.id || target.name;
                const config: Record<string, unknown> = {};
                if (target.schema?.fields) {
                  for (const [fieldKey, field] of Object.entries(target.schema.fields)) {
                    if (target.config[fieldKey] !== undefined) config[fieldKey] = target.config[fieldKey];
                    else if (field.default !== undefined) config[fieldKey] = field.default;
                  }
                } else if (isPlainObj(target.config)) {
                  Object.assign(config, target.config);
                }
                onChange({ ...data, [key]: { ...(target.isCore ? {} : { enabled: target.enabled }), config } });
                showToast(`已添加 ${target.schema?.title || key} 的配置项。`, 'info');
              }}
            >
              <Plus className="size-3.5" /> 从已安装插件添加
            </Button>
          </div>
        ) : (
          <Badge variant="outline" size="xs">所有已安装插件均已列入配置</Badge>
        )}
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title={existingKeys.length === 0 ? '暂无持久化插件配置' : '未找到匹配的插件配置'}
          description={existingKeys.length === 0 ? '从上方下拉列表添加任意核心模块或业务插件。' : '请尝试更换搜索关键词。'}
        />
      ) : (
        <div className="space-y-3">
          {filtered.map((key) => {
            const rawEntry: Record<string, unknown> = isPlainObj(data[key]) ? data[key] : {};
            const entryConfig: Record<string, unknown> = isPlainObj(rawEntry.config) ? rawEntry.config : {};
            const matched = pluginLookup.get(key);
            const hasSchema = Boolean(matched?.schema && Object.keys(matched.schema.fields).length > 0);
            const isCollapsed = Boolean(collapsed[key]);
            const enabled = rawEntry.enabled !== false;
            const extraKeys = hasSchema
              ? Object.keys(entryConfig).filter((entryKey) => !matched?.schema?.fields[entryKey])
              : [];
            return (
              <Card key={key}>
                <CardHeader className="border-b border-zinc-100 px-4 py-3.5 dark:border-zinc-800/80">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setCollapsed((previous) => ({ ...previous, [key]: !previous[key] }))}
                      className="flex min-w-0 items-center gap-2 text-left"
                    >
                      {isCollapsed ? <ChevronRight className="size-4 shrink-0 text-zinc-400" /> : <ChevronDown className="size-4 shrink-0 text-zinc-400" />}
                      <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">{matched?.schema?.title || key}</span>
                      <Badge variant="secondary" size="xs" className="font-mono">{key}</Badge>
                      {matched ? (
                        <Badge variant={matched.isCore ? 'info' : 'outline'} size="xs">{matched.isCore ? '核心底座' : '业务插件'}</Badge>
                      ) : (
                        <Badge variant="outline" size="xs">自定义配置</Badge>
                      )}
                    </button>
                    <div className="flex shrink-0 items-center gap-2.5">
                      {!matched?.isCore && (
                        <div className="flex items-center gap-1.5">
                          <span className="text-[12px] text-zinc-500">{enabled ? '启用' : '停用'}</span>
                          <Switch size="sm" checked={enabled} onCheckedChange={(checked) => updateEntry(key, { enabled: checked })} aria-label={`启停插件 ${key}`} />
                        </div>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => {
                          const next = { ...data };
                          delete next[key];
                          onChange(next);
                        }}
                        title="移除配置项"
                        className="size-7 text-zinc-400 hover:text-red-600"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                {!isCollapsed && (
                  <CardContent className="space-y-4 px-4 pb-4 pt-4">
                    {hasSchema && matched?.schema ? (
                      <>
                        <SchemaForm
                          schema={matched.schema}
                          value={entryConfig}
                          onChange={(next) => updateEntry(key, { config: next })}
                          modelsData={modelsData}
                          columns={2}
                        />
                        {extraKeys.length > 0 && (
                          <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 p-3 dark:border-zinc-800 dark:bg-zinc-950/40">
                            <div className="mb-1.5 text-[12px] font-medium text-zinc-500">未在表单声明的扩展字段</div>
                            <div className="flex flex-wrap gap-1.5">
                              {extraKeys.map((extraKey) => (
                                <Badge key={extraKey} variant="outline" size="xs" className="font-mono">
                                  {extraKey}: {JSON.stringify(entryConfig[extraKey])}
                                </Badge>
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <CustomKeyValueEditor config={entryConfig} onChange={(next) => updateEntry(key, { config: next })} />
                    )}
                  </CardContent>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
