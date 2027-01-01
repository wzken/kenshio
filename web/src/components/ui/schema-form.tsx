import * as React from 'react';
import { RotateCw, X } from 'lucide-react';
import { api, cn } from '../../lib/utils';
import { SECRET_PLACEHOLDER } from '../../lib/secret-placeholder';
import { fetchScopes, type StudioScope } from '../../lib/studio-api';
import type { ModelsPayload, PluginConfigSchema, SchemaField } from '../../types';
import { Button, Input, PasswordInput, Slider, Switch, Textarea } from './primitives';
import { Select } from './select';
import { ModelPicker } from './model-picker';
import { segment4Settings } from '../../../../src/shared/turn-identity';

function StringListField({ value, label, onChange }: {
  value: unknown;
  label: string;
  onChange: (next: string[]) => void;
}) {
  const formatted = Array.isArray(value) ? value.join('\n') : '';
  const [edit, setEdit] = React.useState<{ text: string; formatted: string }>();
  return (
    <Textarea
      rows={3}
      aria-label={label}
      placeholder="每行一项"
      value={edit?.formatted === formatted ? edit.text : formatted}
      onChange={(event) => {
        const text = event.target.value;
        const items = text.split('\n').map((item) => item.trim()).filter(Boolean);
        setEdit({ text, formatted: items.join('\n') });
        onChange(items);
      }}
      onBlur={() => setEdit(undefined)}
      className="text-[13px] font-mono"
    />
  );
}

interface JsonFieldProps {
  value: unknown;
  label: string;
  onChange: (next: unknown) => void;
  invalidText?: string;
  onInvalidText: (text?: string) => void;
}

function JsonField({ value, label, onChange, invalidText, onInvalidText }: JsonFieldProps) {
  const formatted = React.useMemo(() => JSON.stringify(value ?? null, null, 2), [value]);
  const [draft, setDraft] = React.useState(formatted);
  const lastEmitted = React.useRef<unknown>(value);

  React.useEffect(() => {
    if (JSON.stringify(value) === JSON.stringify(lastEmitted.current)) return;
    lastEmitted.current = value;
    setDraft(formatted);
  }, [formatted, value]);

  return (
    <div className="space-y-1.5">
      <Textarea
        rows={6}
        aria-label={label}
        spellCheck={false}
        aria-invalid={invalidText !== undefined}
        value={invalidText ?? draft}
        onChange={(event) => {
          const text = event.target.value;
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            onInvalidText(text);
            return;
          }
          if (invalidText !== undefined) onInvalidText();
          setDraft(text);
          lastEmitted.current = parsed;
          onChange(parsed);
        }}
        onBlur={() => {
          if (invalidText === undefined) setDraft(JSON.stringify(lastEmitted.current ?? null, null, 2));
        }}
        className="text-[13px] font-mono"
      />
      {invalidText !== undefined
        ? <p role="alert" className="text-[12px] text-red-600 dark:text-red-400">JSON 格式无效，请检查引号、括号与逗号。</p>
        : <p className="text-[12px] text-zinc-400">支持对象、数组与标量；只有合法 JSON 才会写入配置。</p>}
    </div>
  );
}

function TurnContextField(props: JsonFieldProps) {
  const { value, invalidText, onChange } = props;
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  const settings = segment4Settings(value);
  // Reveal an invalid draft on remount, but don't collapse as soon as a keystroke repairs it.
  const [open, setOpen] = React.useState(invalidText !== undefined || !source);
  return <div className="space-y-2">
    <div className="divide-y divide-[var(--coss-border)] rounded-xl border border-[var(--coss-border)] px-3">
      {([['identifier', '发言者昵称与 UID'], ['groupNameDisplay', '群名与群号'], ['datetimeSystemPrompt', '当前时间']] as const)
        .map(([key, label]) => <label key={key} className="flex items-center justify-between gap-3 py-2.5 text-[13px]">
          {label}<Switch aria-label={label} checked={settings[key]} disabled={!source || invalidText !== undefined}
            onCheckedChange={checked => onChange({ ...source, [key]: checked })} />
        </label>)}
    </div>
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-[12px] text-[var(--coss-muted)]">消息前缀与完整设置</summary>
      {!source && <p role="alert" className="text-[12px] text-[var(--coss-warning-fg)]">请将完整设置改为 JSON 对象后再调整开关。</p>}
      <JsonField {...props} />
    </details>
  </div>;
}

function PersonaFieldPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [options, setOptions] = React.useState<Array<{ id: string; name: string }>>([]);
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    api<{ personas?: Array<{ id?: string; name?: string }> }>('GET', '/api/cognitive/personas')
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.personas)
          ? res.personas
              .filter((item): item is { id: string; name?: string } => typeof item?.id === 'string' && Boolean(item.id))
              .map((item) => ({ id: item.id, name: item.name || item.id }))
          : [];
        setOptions(list);
      })
      .catch(() => {
        if (active) setOptions([]);
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => { active = false; };
  }, []);

  const hasCurrent = !value || options.some((opt) => opt.id === value);
  return (
    <div className="space-y-1.5">
      <Select selectSize="sm" value={value} onChange={(e) => onChange(e.target.value)} aria-label="选择人格">
        <option value="">{loaded ? '留空（跟随默认人格）' : '正在加载人格列表…'}</option>
        {!hasCurrent && <option value={value}>{value}（当前配置）</option>}
        {options.map((opt) => (
          <option key={opt.id} value={opt.id}>{opt.name} ({opt.id})</option>
        ))}
      </Select>
    </div>
  );
}

function ScopeFieldPicker({
  value,
  multiple,
  onChange,
}: {
  value: string | string[];
  multiple: boolean;
  onChange: (next: string | string[]) => void;
}) {
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const [customInput, setCustomInput] = React.useState('');

  React.useEffect(() => {
    let active = true;
    fetchScopes()
      .then((items) => {
        if (!active) return;
        setScopes(items);
      })
      .catch(() => {
        if (active) setScopes([]);
      });
    return () => { active = false; };
  }, []);

  if (!multiple) {
    const single = typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : '';
    const hasCurrent = !single || scopes.some((item) => item.scopeKey === single);
    return (
      <div className="space-y-1.5">
        <Select selectSize="sm" value={single} onChange={(e) => onChange(e.target.value)} aria-label="选择会话作用域">
          <option value="">留空（不限定作用域）</option>
          {!hasCurrent && <option value={single}>{single}</option>}
          {scopes.map((item) => (
            <option key={item.scopeKey} value={item.scopeKey}>{item.scopeKey}</option>
          ))}
        </Select>
        <Input
          inputSize="sm"
          value={single}
          onChange={(e) => onChange(e.target.value)}
          placeholder="也可直接输入，例如 qq:group:123456"
          className="font-mono text-[12px]"
        />
      </div>
    );
  }

  const selected = Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean)
    : typeof value === 'string' && value.trim()
      ? [value.trim()]
      : [];
  const toggleScope = (key: string) => {
    const next = selected.includes(key) ? selected.filter((item) => item !== key) : [...selected, key];
    onChange(next);
  };
  const addCustom = () => {
    const nextKey = customInput.trim();
    if (!nextKey) return;
    if (!selected.includes(nextKey)) onChange([...selected, nextKey]);
    setCustomInput('');
  };

  return (
    <div className="space-y-2">
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selected.map((key) => (
            <span
              key={key}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--coss-brand-border)] bg-[var(--coss-brand-soft)] px-2 py-0.5 font-mono text-[12px] text-[var(--coss-brand-fg)]"
            >
              {key}
              <button
                type="button"
                onClick={() => toggleScope(key)}
                className="cursor-pointer opacity-70 hover:opacity-100"
                aria-label={`移除 ${key}`}
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {scopes.length > 0 && (
        <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-[var(--coss-border)] p-2">
          {scopes.map((item) => {
            const checked = selected.includes(item.scopeKey);
            return (
              <button
                key={item.scopeKey}
                type="button"
                onClick={() => toggleScope(item.scopeKey)}
                className={cn(
                  'cursor-pointer rounded-md border px-2 py-0.5 font-mono text-[12px] transition-colors',
                  checked
                    ? 'border-[var(--coss-brand)] bg-[var(--coss-brand-soft)] text-[var(--coss-brand-fg)]'
                    : 'border-[var(--coss-border)] text-[var(--coss-muted)] hover:bg-[var(--coss-surface-subtle)] hover:text-[var(--coss-text)]',
                )}
              >
                {item.scopeKey}
              </button>
            );
          })}
        </div>
      )}
      <div className="flex gap-1.5">
        <Input
          inputSize="sm"
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addCustom();
            }
          }}
          placeholder="手动添加作用域，例如 qq:group:123456"
          className="font-mono text-[12px]"
        />
        <Button type="button" variant="outline" size="sm" onClick={addCustom}>添加</Button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Reusable SchemaForm (for Core Rules view & Plugin Config Modals)           */
/* -------------------------------------------------------------------------- */

export interface SchemaFormProps {
  schema: PluginConfigSchema;
  moduleId?: string;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  modelsData: ModelsPayload;
  columns?: 1 | 2;
  /** 配置中心实时搜索：只渲染命中的字段并高亮关键词。 */
  filterTerm?: string;
  /** 非法文本不得进入可提交的 value；跨分类编辑时由父级保管。 */
  invalidJsonDrafts?: Record<string, string>;
  onInvalidJson?: (invalid: boolean, drafts: Record<string, string>) => void;
}

export function SchemaForm({ schema, moduleId, value, onChange, modelsData, columns = 1, filterTerm = '', invalidJsonDrafts, onInvalidJson }: SchemaFormProps) {
  const [localInvalid, setLocalInvalid] = React.useState<Record<string, string>>({});
  const invalid = invalidJsonDrafts ?? localInvalid;
  const term = filterTerm.trim().toLowerCase();
  const allEntries = Object.entries(schema.fields || {});
  const entries = term
    ? allEntries.filter(([key, field]) =>
        key.toLowerCase().includes(term) ||
        String(field.label ?? '').toLowerCase().includes(term) ||
        String(field.help ?? '').toLowerCase().includes(term) ||
        String(field.group ?? '').toLowerCase().includes(term))
    : allEntries;
  const groupedEntries = new Map<string, Array<[string, SchemaField]>>();
  for (const entry of entries) {
    const group = String(entry[1].group ?? '').trim();
    const bucket = groupedEntries.get(group) ?? [];
    bucket.push(entry);
    groupedEntries.set(group, bucket);
  }
  const highlight = (text: string): React.ReactNode => {
    if (!term) return text;
    const lower = text.toLowerCase();
    const index = lower.indexOf(term);
    if (index < 0) return text;
    return (
      <>
        {text.slice(0, index)}
        <mark className="rounded-sm bg-amber-200/80 px-0.5 text-inherit dark:bg-amber-400/30">
          {text.slice(index, index + term.length)}
        </mark>
        {text.slice(index + term.length)}
      </>
    );
  };
  const restartBadge = (field: SchemaField) => field.requiresRestart === true ? (
    <span
      className="inline-flex items-center gap-0.5 rounded border border-amber-300/70 bg-amber-50 px-1 py-0.5 text-[10.5px] font-medium text-amber-700 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-300"
      title="修改此字段后需要重启 Kenshio 才会生效"
    >
      <RotateCw className="size-2.5" />
      需重启
    </span>
  ) : null;
  const updateField = (key: string, nextVal: unknown) => {
    onChange({ ...value, [key]: nextVal });
  };

  const isCompactField = (key: string, field: SchemaField): boolean => {
    if (field.type === 'number' && !field.slider) return true;
    if (field.type === 'string' && !field.secret) {
      return /(prefix|port|host|emoji|level|mode|format|lang|timezone|version|id)$/i.test(key);
    }
    return false;
  };

  const renderField = (key: string, field: SchemaField) => {
    const val = value[key] !== undefined ? value[key] : field.default;
    const JsonEditor = moduleId === 'pipeline' && key === 'segment4' ? TurnContextField : JsonField;

    if (field.type === 'boolean') {
      return (
        <div
          key={key}
          className={cn(
            'group flex items-start justify-between gap-4 transition-colors',
            columns === 1
              ? 'py-3 first:pt-0 last:pb-0'
              : 'rounded-[10px] border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/55 px-3.5 py-2.5',
          )}
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-[var(--coss-text)]">
              <span>{highlight(String(field.label ?? ''))}</span>
              {restartBadge(field)}
              <span
                className={cn(
                  'rounded bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--coss-muted)] transition-opacity',
                  term ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                )}
              >
                {highlight(key)}
              </span>
            </div>
            {field.help && <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">{highlight(String(field.help))}</p>}
          </div>
          <Switch checked={Boolean(val)} onCheckedChange={(checked) => updateField(key, checked)} />
        </div>
      );
    }

    const compact = columns === 1 && isCompactField(key, field);

    return (
      <div
        key={key}
        className={cn('group space-y-1.5', columns === 1 && 'py-3.5 first:pt-0 last:pb-0')}
      >
        <div className="flex items-center justify-between gap-2">
          <label className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-[var(--coss-text)]">
            <span>{highlight(String(field.label ?? ''))}</span>
            {restartBadge(field)}
            <span
              className={cn(
                'rounded bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[11.5px] font-normal text-[var(--coss-muted)] transition-opacity',
                term ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              {highlight(key)}
            </span>
          </label>
        </div>
        {field.help && <p className="text-[12px] leading-relaxed text-[var(--coss-muted)]">{highlight(String(field.help))}</p>}

        {field.type === 'textarea' ? (
          <Textarea
            rows={4}
            value={typeof val === 'string' ? val : ''}
            onChange={(e) => updateField(key, e.target.value)}
            className="text-[13px]"
          />
        ) : field.type === 'json' ? (
          <JsonEditor
            value={val}
            label={field.label}
            invalidText={Object.hasOwn(invalid, key) ? invalid[key] : undefined}
            onInvalidText={(text) => {
              const next = { ...invalid, [key]: text ?? '' };
              if (text === undefined) delete next[key];
              if (!invalidJsonDrafts) setLocalInvalid(next);
              onInvalidJson?.(Object.keys(next).length > 0, next);
            }}
            onChange={(next) => updateField(key, next)}
          />
        ) : field.type === 'string[]' ? (
          <StringListField value={val} label={field.label} onChange={(next) => updateField(key, next)} />
        ) : field.type === 'select' ? (
          <Select
            selectSize="sm"
            wrapperClassName={columns === 1 ? 'max-w-sm' : undefined}
            value={typeof val === 'string' ? val : field.options[0] ?? ''}
            onChange={(e) => updateField(key, e.target.value)}
            options={field.options.map((opt, idx) => ({
              value: opt,
              label: field.labels?.[idx] || opt,
            }))}
          />
        ) : field.type === 'number' ? (
          <div className={cn('flex items-center gap-3', !field.slider && compact && 'max-w-xs')}>
            {field.slider && (
              <Slider
                min={field.slider.min}
                max={field.slider.max}
                step={field.slider.step ?? 1}
                value={typeof val === 'number' ? val : field.slider.min}
                onValueChange={(num) => updateField(key, num)}
                className="flex-1"
              />
            )}
            <Input
              type="number"
              inputSize="sm"
              aria-label={field.label}
              min={field.min}
              max={field.max}
              step={field.integer ? 1 : 'any'}
              value={typeof val === 'number' || typeof val === 'string' ? val : ''}
              onChange={(e) => {
                const { validity, value, valueAsNumber } = e.target;
                updateField(key, validity.badInput ? null : value === '' ? undefined : valueAsNumber);
              }}
              className={cn('font-mono', field.slider ? 'w-28' : 'w-full')}
            />
          </div>
        ) : field.type === 'model' ? (
          <ModelPicker
            value={val && typeof val === 'object' ? val : { uid: typeof val === 'string' ? val : '' }}
            onChange={(next) => updateField(key, next)}
            modelsData={modelsData}
            filter={
              field.modelFilter?.capability === 'vision'
                ? { vision: true }
                : field.modelFilter?.capability === 'embedding'
                  ? { embedding: true }
                  : field.modelFilter?.capability === 'tools'
                    ? { tools: true }
                    : undefined
            }
            placeholder="留空走全局角色默认，或选择/输入模型 UID"
          />
        ) : field.type === 'persona' ? (
          <PersonaFieldPicker
            value={typeof val === 'string' ? val : ''}
            onChange={(next) => updateField(key, next)}
          />
        ) : field.type === 'scope' ? (
          <ScopeFieldPicker
            value={field.multiple ? (Array.isArray(val) ? val : []) : (typeof val === 'string' ? val : '')}
            multiple={Boolean(field.multiple)}
            onChange={(next) => updateField(key, next)}
          />
        ) : field.secret ? (
          <PasswordInput
            inputSize="sm"
            value={typeof val === 'string' && val === SECRET_PLACEHOLDER ? '' : typeof val === 'string' ? val : ''}
            placeholder={
              typeof val === 'string' && val === SECRET_PLACEHOLDER
                ? '已设置（留空表示保持不变）'
                : '未设置'
            }
            onChange={(e) => updateField(key, e.target.value)}
          />
        ) : (
          <Input
            inputSize="sm"
            aria-label={field.label}
            value={typeof val === 'string' ? val : ''}
            onChange={(e) => updateField(key, e.target.value)}
            className={compact ? 'max-w-xs' : undefined}
          />
        )}
      </div>
    );
  };

  const fieldsClassName = cn(
    columns === 2
      ? 'grid grid-cols-1 gap-4 md:grid-cols-2'
      : 'flex flex-col divide-y divide-[var(--coss-border)]',
  );

  return (
    <div data-config-dirty={Object.keys(invalid).length > 0} className="space-y-5">
      {entries.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--coss-border-strong)] px-4 py-6 text-center text-[13px] text-[var(--coss-muted)]">
          没有匹配「{filterTerm}」的配置项，换个关键词试试。
        </p>
      ) : (
        [...groupedEntries.entries()].map(([group, items]) => (
          <section key={group || '__default'} className="space-y-1">
            {group && (
              <div className="flex items-center gap-2 pb-1.5">
                <h3 className="text-[12px] font-semibold tracking-wide text-[var(--coss-muted)]">
                  {highlight(group)}
                </h3>
                <span className="rounded bg-[var(--coss-surface-subtle)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--coss-muted)]">
                  {items.length}
                </span>
                <span className="h-px flex-1 bg-[var(--coss-border)]" />
              </div>
            )}
            {(() => {
              const basic = items.filter(([, field]) => field.advanced !== true);
              const advanced = items.filter(([, field]) => field.advanced === true);
              return (
                <>
                  {basic.length > 0 && (
                    <div className={fieldsClassName}>
                      {basic.map(([key, field]) => renderField(key, field))}
                    </div>
                  )}
                  {advanced.length > 0 && (
                    <details
                      open={term ? true : undefined}
                      data-schema-advanced="true"
                      className="mt-2.5 rounded-xl border border-[var(--coss-border)] bg-[var(--coss-surface-subtle)]/55 px-3.5 py-2.5"
                    >
                      <summary className="cursor-pointer select-none text-[12.5px] font-medium text-[var(--coss-muted)] hover:text-[var(--coss-text)]">
                        高级设置（{advanced.length}）
                        {term && <span className="ml-1.5 text-[11.5px] font-normal text-amber-600 dark:text-amber-400">搜索匹配已展开</span>}
                      </summary>
                      <div className={cn('mt-2.5', fieldsClassName)}>
                        {advanced.map(([key, field]) => renderField(key, field))}
                      </div>
                    </details>
                  )}
                </>
              );
            })()}
          </section>
        ))
      )}
    </div>
  );
}
