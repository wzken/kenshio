import * as React from 'react';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown, Search } from 'lucide-react';
import { cn } from '../../lib/utils';
import { fieldBaseClass } from './primitives';
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

export interface SelectProps
  extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size' | 'value' | 'defaultValue'> {
  value?: string | number;
  defaultValue?: string | number;
  options?: SelectOption[];
  selectSize?: 'sm' | 'md';
  wrapperClassName?: string;
  popupClassName?: string;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  onValueChange?: (value: string) => void;
}

const EMPTY_SELECT_SENTINEL = '__KENSHIO_SELECT_EMPTY__';

function encodeSelectValue(raw: string): string {
  return raw === '' ? EMPTY_SELECT_SENTINEL : raw;
}

function decodeSelectValue(encoded: string): string {
  return encoded === EMPTY_SELECT_SENTINEL ? '' : encoded;
}

function textFromNode(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textFromNode).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return textFromNode(node.props.children);
  }
  return '';
}

function extractOptionsFromChildren(
  children: React.ReactNode,
  group?: string,
): SelectOption[] {
  const out: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      const props = child.props as { children?: React.ReactNode };
      out.push(...extractOptionsFromChildren(props.children, group));
      return;
    }
    if (child.type === 'optgroup') {
      const props = child.props as { label?: string; children?: React.ReactNode };
      out.push(...extractOptionsFromChildren(props.children, props.label));
      return;
    }
    if (child.type === 'option') {
      const props = child.props as {
        value?: string | number;
        disabled?: boolean;
        children?: React.ReactNode;
      };
      const label = textFromNode(props.children);
      const value = props.value !== undefined ? String(props.value) : label;
      out.push({ value, label: label || value, disabled: props.disabled, group });
    }
  });
  return out;
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      className,
      wrapperClassName,
      popupClassName,
      options,
      selectSize = 'md',
      children,
      value,
      defaultValue,
      onChange,
      onValueChange,
      disabled,
      name,
      id,
      title,
      placeholder,
      searchable,
      searchPlaceholder = '筛选选项…',
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      'aria-describedby': ariaDescribedBy,
    },
    ref,
  ) => {
    const [query, setQuery] = React.useState('');
    const [open, setOpen] = React.useState(false);

    const parsedOptions = React.useMemo<SelectOption[]>(() => {
      if (options) return options;
      return extractOptionsFromChildren(children);
    }, [options, children]);

    const currentValue = value !== undefined ? String(value) : undefined;
    const initialValue = defaultValue !== undefined ? String(defaultValue) : undefined;

    const encodedCurrent = currentValue !== undefined ? encodeSelectValue(currentValue) : undefined;
    const encodedDefault = initialValue !== undefined ? encodeSelectValue(initialValue) : undefined;

    const labelByEncoded = React.useMemo(() => {
      const map = new Map<string, string>();
      for (const opt of parsedOptions) {
        map.set(encodeSelectValue(opt.value), opt.label);
      }
      return map;
    }, [parsedOptions]);

    const itemsMap = React.useMemo(() => {
      const map: Record<string, string> = {};
      for (const opt of parsedOptions) {
        map[encodeSelectValue(opt.value)] = opt.label;
      }
      return map;
    }, [parsedOptions]);

    const showSearch = searchable === true && parsedOptions.length >= 6;
    const normalizedQuery = query.trim().toLowerCase();
    const visibleOptions = React.useMemo(() => {
      if (!showSearch || !normalizedQuery) return parsedOptions;
      return parsedOptions.filter(
        (opt) =>
          opt.label.toLowerCase().includes(normalizedQuery) ||
          opt.value.toLowerCase().includes(normalizedQuery) ||
          (opt.group && opt.group.toLowerCase().includes(normalizedQuery)),
      );
    }, [parsedOptions, showSearch, normalizedQuery]);

    const groupedOptions = React.useMemo(() => {
      const hasGroups = visibleOptions.some((opt) => Boolean(opt.group));
      if (!hasGroups) return null;
      const groups: Array<{ group: string; items: SelectOption[] }> = [];
      const index = new Map<string, SelectOption[]>();
      for (const opt of visibleOptions) {
        const key = opt.group ?? '';
        let list = index.get(key);
        if (!list) {
          list = [];
          index.set(key, list);
          groups.push({ group: key, items: list });
        }
        list.push(opt);
      }
      return groups;
    }, [visibleOptions]);

    const handleValueChange = (nextEncoded: string | null) => {
      if (nextEncoded === null) return;
      const next = decodeSelectValue(nextEncoded);
      onValueChange?.(next);
      if (onChange) {
        const synthetic = {
          target: { value: next, name: name ?? '' },
          currentTarget: { value: next, name: name ?? '' },
        } as unknown as React.ChangeEvent<HTMLSelectElement>;
        onChange(synthetic);
      }
    };

    const renderOptionItem = (opt: SelectOption) => {
      const encoded = encodeSelectValue(opt.value);
      return (
        <BaseSelect.Item
          key={encoded}
          value={encoded}
          disabled={opt.disabled}
          className={cn(
            'relative flex w-full cursor-pointer select-none items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] text-zinc-700 outline-none transition-colors duration-100',
            'data-[highlighted]:bg-zinc-100 data-[highlighted]:text-zinc-950 dark:text-zinc-200 dark:data-[highlighted]:bg-white/[0.08] dark:data-[highlighted]:text-zinc-50',
            'data-[selected]:font-medium data-[selected]:text-teal-700 dark:data-[selected]:text-teal-300',
            'data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
          )}
        >
          <BaseSelect.ItemText className="min-w-0 truncate">{opt.label}</BaseSelect.ItemText>
          <BaseSelect.ItemIndicator className="inline-flex shrink-0 items-center text-teal-600 dark:text-teal-400">
            <Check className="size-3.5" />
          </BaseSelect.ItemIndicator>
        </BaseSelect.Item>
      );
    };

    const displayLabel =
      encodedCurrent !== undefined
        ? labelByEncoded.get(encodedCurrent) ?? (currentValue || placeholder || '')
        : undefined;

    return (
      <div className={cn('relative inline-flex w-full min-w-0 items-center', wrapperClassName)}>
        <BaseSelect.Root
          value={encodedCurrent}
          defaultValue={encodedDefault}
          items={itemsMap}
          disabled={disabled}
          name={name}
          modal={false}
          open={open}
          onOpenChange={(nextOpen) => {
            setOpen(nextOpen);
            if (!nextOpen) setQuery('');
          }}
          onValueChange={handleValueChange}
        >
          <BaseSelect.Trigger
            ref={ref}
            id={id}
            title={title ?? displayLabel}
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            aria-describedby={ariaDescribedBy}
            className={cn(
              fieldBaseClass,
              'group inline-flex items-center justify-between gap-2 text-left cursor-pointer active:scale-[0.99] motion-reduce:active:scale-100',
              'hover:border-black/[0.16] dark:hover:border-white/[0.18]',
              'data-[popup-open]:border-[#0f766e] data-[popup-open]:ring-2 data-[popup-open]:ring-[#0f766e]/15 dark:data-[popup-open]:border-[#38b2ac] dark:data-[popup-open]:ring-[#38b2ac]/20',
              selectSize === 'sm' ? 'h-9 px-2.5 text-[13px]' : 'h-[38px] px-3.5 text-sm',
              className,
            )}
          >
            <BaseSelect.Value className="min-w-0 flex-1 truncate">
              {(val: string | null) => {
                if (val === null || val === undefined) {
                  return <span className="text-zinc-400 dark:text-zinc-500">{placeholder ?? '请选择'}</span>;
                }
                const resolved = labelByEncoded.get(val) ?? decodeSelectValue(val);
                if (!resolved && placeholder) {
                  return <span className="text-zinc-400 dark:text-zinc-500">{placeholder}</span>;
                }
                return resolved;
              }}
            </BaseSelect.Value>
            <BaseSelect.Icon className="inline-flex shrink-0 items-center text-zinc-400 transition-transform duration-[160ms] ease-[var(--ease-out)] group-data-[popup-open]:rotate-180 motion-reduce:transition-none">
              <ChevronDown className="size-3.5" />
            </BaseSelect.Icon>
          </BaseSelect.Trigger>

          <BaseSelect.Portal>
            <BaseSelect.Positioner
              alignItemWithTrigger={false}
              side="bottom"
              align="start"
              sideOffset={6}
              collisionPadding={8}
              className="z-[60]"
            >
              <BaseSelect.Popup
                className={cn(
                  'coss-popup-transition min-w-[var(--anchor-width)] max-w-[min(24rem,calc(100vw-1rem))] overflow-hidden rounded-xl border border-black/[0.09] bg-white text-zinc-900 shadow-[0_14px_36px_-8px_rgba(9,9,11,0.16)] outline-none dark:border-white/[0.11] dark:bg-[#181a1f] dark:text-zinc-100 dark:shadow-[0_18px_42px_-8px_rgba(0,0,0,0.72)]',
                  popupClassName,
                )}
              >
                {showSearch && (
                  <div className="border-b border-black/[0.07] p-1.5 dark:border-white/[0.08]">
                    <div className="relative flex items-center">
                      <Search className="pointer-events-none absolute left-2.5 size-3.5 text-zinc-400" />
                      <input
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key !== 'Escape' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') {
                            e.stopPropagation();
                          }
                        }}
                        placeholder={searchPlaceholder}
                        className="h-8 w-full rounded-lg bg-zinc-100/80 pl-8 pr-2 text-[12px] text-zinc-900 outline-none placeholder:text-zinc-400 focus:bg-zinc-100 dark:bg-white/[0.06] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:bg-white/[0.09]"
                      />
                    </div>
                  </div>
                )}
                <BaseSelect.List className="max-h-[min(18rem,var(--available-height,18rem))] overflow-y-auto p-1">
                  {visibleOptions.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[12px] text-zinc-400 dark:text-zinc-500">
                      没有匹配的选项
                    </div>
                  ) : groupedOptions ? (
                    groupedOptions.map((grp, idx) => (
                      <BaseSelect.Group key={grp.group || `grp-${idx}`} className={idx > 0 ? 'mt-1' : undefined}>
                        {grp.group && (
                          <BaseSelect.GroupLabel className="px-2.5 py-1 text-[11px] font-medium text-zinc-400 dark:text-zinc-500">
                            {grp.group}
                          </BaseSelect.GroupLabel>
                        )}
                        {grp.items.map(renderOptionItem)}
                      </BaseSelect.Group>
                    ))
                  ) : (
                    visibleOptions.map(renderOptionItem)
                  )}
                </BaseSelect.List>
              </BaseSelect.Popup>
            </BaseSelect.Positioner>
          </BaseSelect.Portal>
        </BaseSelect.Root>
      </div>
    );
  },
);
Select.displayName = 'Select';

