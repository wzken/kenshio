import * as React from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import { Select as BaseSelect } from '@base-ui/react/select';
import { Slider as BaseSlider } from '@base-ui/react/slider';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { Tooltip } from '@base-ui/react/tooltip';
import { cva, type VariantProps } from 'class-variance-authority';
// 后端 GET 用哨兵替代 secret 明文，前端展示为“已设置”空输入，回传哨兵即保持原值
const SECRET_PLACEHOLDER = '__KENSHIO_KEEP__';
import {
  Check,
  ChevronDown,
  Cpu,
  Eye,
  EyeOff,
  HelpCircle,
  Loader2,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { api, cn, formatContextWindow } from '../../lib/utils';
import type {
  ModelCallParams,
  ModelsPayload,
  PluginConfigSchema,
  SchemaField,
} from '../../types';

/* -------------------------------------------------------------------------- */
/* Button                                                                     */
/* -------------------------------------------------------------------------- */

export const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-[140ms] ease-[var(--ease-out)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600/25 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none motion-reduce:active:scale-100 dark:focus-visible:ring-teal-400/25',
  {
    variants: {
      variant: {
        default:
          'bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-white',
        brand:
          'bg-[#0f766e] text-white hover:bg-[#115e59] shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] dark:bg-[#38b2ac] dark:text-[#051d1c] dark:hover:bg-[#4fd1c5]',
        secondary:
          'bg-zinc-200/70 text-zinc-800 hover:bg-zinc-200 dark:bg-white/[0.07] dark:text-zinc-100 dark:hover:bg-white/[0.11]',
        outline:
          'border border-black/[0.09] bg-white text-zinc-700 hover:bg-zinc-50 hover:border-black/[0.15] hover:text-zinc-950 dark:border-white/[0.1] dark:bg-[#181a1f] dark:text-zinc-200 dark:hover:bg-white/[0.06] dark:hover:border-white/[0.18]',
        ghost:
          'text-zinc-600 hover:bg-black/[0.045] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-zinc-50',
        destructive:
          'bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500',
        success:
          'bg-emerald-700 text-white hover:bg-emerald-800 dark:bg-emerald-500 dark:text-zinc-950 dark:hover:bg-emerald-400',
      },
      size: {
        xs: 'h-8 px-2.5 text-[12px] rounded-lg',
        sm: 'h-9 px-3.5 text-[13px]',
        md: 'h-[38px] px-4 text-sm',
        icon: 'h-9 w-9 p-0 text-sm',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'sm',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, loading, disabled, children, type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {loading && <Loader2 className="size-3.5 animate-spin shrink-0" />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';

/* -------------------------------------------------------------------------- */
/* Badge                                                                      */
/* -------------------------------------------------------------------------- */

export const badgeVariants = cva(
  'inline-flex items-center gap-1 rounded-md border font-medium leading-none whitespace-nowrap transition-colors',
  {
    variants: {
      variant: {
        default:
          'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950',
        secondary:
          'border-zinc-200/80 bg-zinc-100/90 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-800/80 dark:text-zinc-300',
        outline:
          'border-zinc-200 bg-transparent text-zinc-600 dark:border-zinc-800 dark:text-zinc-400',
        success:
          'border-emerald-200/90 bg-emerald-50 text-emerald-700 dark:border-emerald-900/70 dark:bg-emerald-950/50 dark:text-emerald-300',
        warning:
          'border-amber-200/90 bg-amber-50 text-amber-700 dark:border-amber-900/70 dark:bg-amber-950/50 dark:text-amber-300',
        destructive:
          'border-red-200/90 bg-red-50 text-red-700 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-300',
        info:
          'border-blue-200/90 bg-blue-50 text-blue-700 dark:border-blue-900/70 dark:bg-blue-950/50 dark:text-blue-300',
      },
      size: {
        xs: 'px-1.5 py-0.5 text-[12px]',
        sm: 'px-2 py-0.5 text-[12px]',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'sm',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant, size, ...props }, ref) => (
    <span ref={ref} className={cn(badgeVariants({ variant, size }), className)} {...props} />
  ),
);
Badge.displayName = 'Badge';

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

export const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'rounded-[14px] border border-black/[0.08] bg-white text-zinc-900 shadow-[0_1px_2px_rgba(15,23,42,0.035)] dark:border-white/[0.08] dark:bg-[#14161a] dark:text-zinc-100 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]',
        className,
      )}
      {...props}
    />
  ),
);
Card.displayName = 'Card';

export const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex flex-col gap-1 px-5 pt-5 pb-3', className)} {...props} />
  ),
);
CardHeader.displayName = 'CardHeader';

export const CardTitle = React.forwardRef<HTMLHeadingElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h3 ref={ref} className={cn('text-sm font-semibold tracking-tight text-zinc-950 dark:text-zinc-50', className)} {...props} />
  ),
);
CardTitle.displayName = 'CardTitle';

export const CardDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <p ref={ref} className={cn('text-[13px] text-zinc-500 dark:text-zinc-400 leading-relaxed', className)} {...props} />
));
CardDescription.displayName = 'CardDescription';

export const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('px-5 pb-5', className)} {...props} />
  ),
);
CardContent.displayName = 'CardContent';

export const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'flex items-center justify-between gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800/80',
        className,
      )}
      {...props}
    />
  ),
);
CardFooter.displayName = 'CardFooter';

/* -------------------------------------------------------------------------- */
/* Input & PasswordInput & Textarea & Select                                  */
/* -------------------------------------------------------------------------- */

const fieldBaseClass =
  'w-full rounded-[10px] border border-black/[0.1] bg-white text-zinc-900 placeholder:text-zinc-400 transition-colors duration-150 focus:outline-none focus:border-[#0f766e] focus:ring-2 focus:ring-[#0f766e]/15 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/[0.1] dark:bg-[#101216] dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-[#38b2ac] dark:focus:ring-[#38b2ac]/20';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  inputSize?: 'sm' | 'md';
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, inputSize = 'md', ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        fieldBaseClass,
        inputSize === 'sm' ? 'h-9 px-2.5 text-[13px]' : 'h-[38px] px-3.5 text-sm',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export interface PasswordInputProps extends Omit<InputProps, 'type'> {
  wrapperClassName?: string;
}

export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className, wrapperClassName, inputSize = 'md', ...props }, ref) => {
    const [visible, setVisible] = React.useState(false);
    return (
      <div className={cn('relative flex items-center', wrapperClassName)}>
        <Input
          ref={ref}
          type={visible ? 'text' : 'password'}
          inputSize={inputSize}
          className={cn('pr-9', className)}
          {...props}
        />
        <button
          type="button"
          tabIndex={-1}
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? '隐藏内容' : '显示内容'}
          className="absolute right-2 inline-flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 transition-colors cursor-pointer"
        >
          {visible ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
      </div>
    );
  },
);
PasswordInput.displayName = 'PasswordInput';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(fieldBaseClass, 'min-h-[76px] px-3 py-2 text-sm leading-relaxed', className)}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';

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

/* -------------------------------------------------------------------------- */
/* Switch (@base-ui/react/switch)                                             */
/* -------------------------------------------------------------------------- */

export interface SwitchProps {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  name?: string;
  size?: 'sm' | 'md';
  className?: string;
  'aria-label'?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  onChange,
  disabled,
  id,
  name,
  size = 'md',
  className,
  'aria-label': ariaLabel,
}: SwitchProps) {
  const isSm = size === 'sm';
  return (
    <BaseSwitch.Root
      id={id}
      name={name}
      checked={Boolean(checked)}
      disabled={disabled}
      aria-label={ariaLabel}
      onCheckedChange={(next) => {
        onCheckedChange?.(next);
        onChange?.(next);
      }}
      className={cn(
        'relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/30 dark:focus-visible:ring-teal-400/30 disabled:cursor-not-allowed disabled:opacity-50',
        'bg-slate-200 data-[checked]:bg-teal-600 dark:bg-slate-700/80 dark:data-[checked]:bg-teal-400',
        isSm ? 'h-4.5 w-8 p-0.5' : 'h-5.5 w-9.5 p-0.5',
        className,
      )}
    >
      <BaseSwitch.Thumb
        className={cn(
          'pointer-events-none block rounded-full bg-white shadow-xs transition-transform duration-150 dark:bg-slate-950 dark:data-[unchecked]:bg-slate-200',
          isSm
            ? 'size-3.5 translate-x-0 data-[checked]:translate-x-3.5'
            : 'size-4.5 translate-x-0 data-[checked]:translate-x-4',
        )}
      />
    </BaseSwitch.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* Slider (@base-ui/react/slider)                                             */
/* -------------------------------------------------------------------------- */

export interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onValueChange?: (value: number) => void;
  onChange?: (value: number) => void;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}

export function Slider({
  value,
  min = 0,
  max = 100,
  step = 1,
  onValueChange,
  onChange,
  disabled,
  className,
  'aria-label': ariaLabel,
}: SliderProps) {
  const safeVal = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
  return (
    <BaseSlider.Root
      value={safeVal}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(next) => {
        const num = typeof next === 'number' ? next : next[0];
        if (typeof num === 'number' && Number.isFinite(num)) {
          onValueChange?.(num);
          onChange?.(num);
        }
      }}
      className={cn('relative flex w-full touch-none select-none items-center py-2', className)}
    >
      <BaseSlider.Control className="flex w-full cursor-pointer items-center data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50">
        <BaseSlider.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
          <BaseSlider.Indicator className="h-full rounded-full bg-teal-600 dark:bg-teal-400" />
          <BaseSlider.Thumb
            aria-label={ariaLabel}
            className="size-4 rounded-full border border-teal-700/25 bg-white shadow-sm ring-offset-white transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/35 dark:border-teal-300/40 dark:bg-slate-50 dark:focus-visible:ring-teal-400/40"
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* Modal (@base-ui/react/dialog)                                              */
/* -------------------------------------------------------------------------- */

const modalSizeMap = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-5xl',
  full: 'max-w-[94vw]',
} as const;

export interface ModalProps {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  onClose?: () => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  footer?: React.ReactNode;
  size?: keyof typeof modalSizeMap;
  preventClose?: boolean;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}

export function Modal({
  open,
  onOpenChange,
  onClose,
  title,
  description,
  footer,
  size = 'md',
  preventClose = false,
  className,
  bodyClassName,
  children,
}: ModalProps) {
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && preventClose) return;
    onOpenChange?.(nextOpen);
    if (!nextOpen) onClose?.();
  };

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange} disablePointerDismissal={preventClose}>
      <Dialog.Portal>
        <Dialog.Backdrop className="coss-backdrop-transition fixed inset-0 z-50 bg-zinc-950/45 backdrop-blur-[3px] dark:bg-black/65" />
        <Dialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
          <Dialog.Popup
            className={cn(
              'coss-popup-transition coss-modal-popup relative flex w-full max-h-[88vh] flex-col rounded-2xl border border-black/[0.08] bg-white text-zinc-950 shadow-[0_24px_64px_-12px_rgba(9,9,11,0.22)] outline-none dark:border-white/[0.1] dark:bg-zinc-900 dark:text-zinc-50 dark:shadow-[0_24px_64px_-12px_rgba(0,0,0,0.75)]',
              modalSizeMap[size],
              className,
            )}
          >
            {(title !== undefined || description !== undefined) && (
              <div className="flex items-start justify-between gap-3 border-b border-zinc-100 px-5 py-4 dark:border-zinc-800/80 shrink-0">
                <div className="min-w-0 space-y-0.5">
                  {title !== undefined && (
                    <Dialog.Title className="text-base font-semibold tracking-tight text-zinc-950 dark:text-zinc-50">
                      {title}
                    </Dialog.Title>
                  )}
                  {description !== undefined && (
                    <Dialog.Description className="text-[13px] text-zinc-500 dark:text-zinc-400">
                      {description}
                    </Dialog.Description>
                  )}
                </div>
                {!preventClose && (
                  <Dialog.Close
                    aria-label="关闭弹窗"
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 transition-colors cursor-pointer"
                  >
                    <X className="size-4" />
                  </Dialog.Close>
                )}
              </div>
            )}

            <div className={cn('flex-1 overflow-y-auto px-5 py-4', bodyClassName)}>{children}</div>

            {footer !== undefined && (
              <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/60 px-5 py-3.5 rounded-b-2xl dark:border-zinc-800/80 dark:bg-zinc-950/40 shrink-0">
                {footer}
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* Tabs (@base-ui/react/tabs)                                                 */
/* -------------------------------------------------------------------------- */

export interface TabsProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  className?: string;
  children: React.ReactNode;
}

export function Tabs({ value, defaultValue, onValueChange, className, children }: TabsProps) {
  return (
    <BaseTabs.Root
      value={value}
      defaultValue={defaultValue}
      onValueChange={(next) => {
        if (next !== null && next !== undefined) {
          onValueChange?.(String(next));
        }
      }}
      className={cn('flex flex-col', className)}
    >
      {children}
    </BaseTabs.Root>
  );
}

export function TabsList({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <BaseTabs.List
      className={cn(
        'inline-flex flex-wrap items-center gap-1 rounded-xl border border-zinc-200/80 bg-zinc-100/80 p-1 dark:border-zinc-800/90 dark:bg-zinc-900/90',
        className,
      )}
      {...props}
    />
  );
}

export interface TabsTriggerProps {
  value: string;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}

export function TabsTrigger({ value, disabled, className, children }: TabsTriggerProps) {
  return (
    <BaseTabs.Tab
      value={value}
      disabled={disabled}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium text-zinc-600 transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease-out)] cursor-pointer select-none',
        'hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100',
        'data-[active]:bg-white data-[active]:text-zinc-950 data-[active]:shadow-[0_1px_2px_rgba(9,9,11,0.06)] dark:data-[active]:bg-zinc-800 dark:data-[active]:text-zinc-50',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-900/20 disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
    >
      {children}
    </BaseTabs.Tab>
  );
}

export interface TabsContentProps {
  value: string;
  className?: string;
  /**
   * 切走 Tab 时是否保留面板 DOM（Base UI `Tabs.Panel keepMounted`）。
   * 页签里带可编辑草稿时打开，避免切一次页签就丢未保存内容。
   */
  keepMounted?: boolean;
  children: React.ReactNode;
}

export function TabsContent({ value, className, keepMounted = false, children }: TabsContentProps) {
  return (
    <BaseTabs.Panel
      value={value}
      keepMounted={keepMounted}
      className={cn('mt-4 outline-none', className)}
    >
      {children}
    </BaseTabs.Panel>
  );
}

/* -------------------------------------------------------------------------- */
/* DropdownMenu (@base-ui/react/menu)                                         */
/* -------------------------------------------------------------------------- */

export interface DropdownMenuItem {
  id?: string;
  label?: React.ReactNode;
  icon?: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  separator?: boolean;
  badge?: string;
}

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  items: DropdownMenuItem[];
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom' | 'left' | 'right';
  sideOffset?: number;
  className?: string;
  contentClassName?: string;
}

export function DropdownMenu({
  trigger,
  items,
  align = 'end',
  side = 'bottom',
  sideOffset = 6,
  className,
  contentClassName,
}: DropdownMenuProps) {
  const triggerNode = React.isValidElement(trigger) ? (
    <Menu.Trigger render={trigger as React.ReactElement} className={className} />
  ) : (
    <Menu.Trigger className={cn('inline-flex items-center cursor-pointer', className)}>
      {trigger}
    </Menu.Trigger>
  );

  return (
    <Menu.Root>
      {triggerNode}
      <Menu.Portal>
        <Menu.Positioner align={align} side={side} sideOffset={sideOffset} className="z-[60]">
          <Menu.Popup
            className={cn(
              'coss-popup-transition min-w-44 rounded-xl border border-black/[0.08] bg-white p-1 text-zinc-900 shadow-[0_12px_32px_-4px_rgba(9,9,11,0.14)] outline-none dark:border-white/[0.1] dark:bg-zinc-900 dark:text-zinc-100 dark:shadow-[0_12px_32px_-4px_rgba(0,0,0,0.65)]',
              contentClassName,
            )}
          >
            {items.map((item, idx) => {
              if (item.separator) {
                return (
                  <Menu.Separator
                    key={item.id ?? `sep-${idx}`}
                    className="my-1 h-px bg-zinc-100 dark:bg-zinc-800"
                  />
                );
              }
              return (
                <Menu.Item
                  key={item.id ?? `item-${idx}`}
                  disabled={item.disabled}
                  onClick={() => item.onClick?.()}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[13px] font-medium outline-none transition-colors cursor-pointer select-none',
                    item.destructive
                      ? 'text-red-600 data-[highlighted]:bg-red-50 dark:text-red-400 dark:data-[highlighted]:bg-red-950/50'
                      : 'text-zinc-700 data-[highlighted]:bg-zinc-100 data-[highlighted]:text-zinc-950 dark:text-zinc-300 dark:data-[highlighted]:bg-zinc-800 dark:data-[highlighted]:text-zinc-50',
                    item.disabled && 'pointer-events-none opacity-45',
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {item.icon && <span className="shrink-0 opacity-80">{item.icon}</span>}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge && (
                    <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[12px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                      {item.badge}
                    </span>
                  )}
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* EmptyState                                                                 */
/* -------------------------------------------------------------------------- */

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200/90 bg-slate-50/55 px-6 py-11 text-center dark:border-slate-800 dark:bg-[#0c111b]/60',
        className,
      )}
    >
      {icon && (
        <div className="mb-3.5 flex size-11 items-center justify-center rounded-2xl border border-teal-200/70 bg-teal-50/70 text-teal-700 shadow-2xs dark:border-teal-500/20 dark:bg-teal-500/10 dark:text-teal-300">
          {icon}
        </div>
      )}
      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</div>
      {description && (
        <p className="mt-1.5 max-w-md text-[13px] text-slate-500 dark:text-slate-400 leading-relaxed">
          {description}
        </p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* TooltipHint (@base-ui/react/tooltip)                                       */
/* -------------------------------------------------------------------------- */

export interface TooltipHintProps {
  content: React.ReactNode;
  children?: React.ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}

export function TooltipHint({ content, children, side = 'top', className }: TooltipHintProps) {
  if (!content) return <>{children}</>;
  return (
    <Tooltip.Provider delay={180}>
      <Tooltip.Root>
        {children && React.isValidElement(children) ? (
          <Tooltip.Trigger render={children as React.ReactElement} className={className} />
        ) : (
          <Tooltip.Trigger
            render={
              <span
                role="button"
                tabIndex={0}
                className={cn(
                  'inline-flex items-center justify-center text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 cursor-help',
                  className,
                )}
              />
            }
          >
            {children ?? <HelpCircle className="size-3.5" />}
          </Tooltip.Trigger>
        )}
        <Tooltip.Portal>
          <Tooltip.Positioner side={side} sideOffset={6} className="z-[60]">
            <Tooltip.Popup className="coss-popup-transition max-w-xs rounded-lg border border-zinc-800/10 bg-zinc-900 px-2.5 py-1.5 text-[12px] leading-relaxed text-zinc-50 shadow-md dark:border-zinc-700/80 dark:bg-zinc-100 dark:text-zinc-950">
              {content}
            </Tooltip.Popup>
          </Tooltip.Positioner>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/* -------------------------------------------------------------------------- */
/* Particle: ModelPicker (AstrBot-style Friendly Model Selector + Params)     */
/* -------------------------------------------------------------------------- */

export interface ModelPickerProps {
  value?: { uid?: string; params?: Record<string, any> };
  onChange: (val: { uid: string; params?: Record<string, any> }) => void;
  modelsData: ModelsPayload;
  filter?: { vision?: boolean; tools?: boolean; embedding?: boolean; decision?: boolean };
  placeholder?: string;
  showParams?: boolean;
  disabled?: boolean;
  className?: string;
}

interface EffectiveModelItem {
  uid: string;
  endpointId: string;
  modelId: string;
  contextWindow?: number;
  defaultParams?: ModelCallParams;
  capabilities: {
    vision: boolean;
    tools: boolean;
    jsonMode: boolean;
    reasoning: boolean;
    embedding: boolean;
    decision?: boolean;
  };
}

function getEffectiveModelList(
  modelsData: ModelsPayload,
  filter?: { vision?: boolean; tools?: boolean; embedding?: boolean; decision?: boolean },
): { groups: Array<{ endpointId: string; protocol?: string; models: EffectiveModelItem[] }>; byUid: Map<string, EffectiveModelItem> } {
  const endpoints = modelsData?.endpoints?.endpoints ?? [];
  const disabledEndpointIds = new Set(
    endpoints.filter((ep) => ep.enabled === false).map((ep) => ep.id),
  );
  const endpointProto = new Map(endpoints.map((ep) => [ep.id, ep.protocol]));
  const catalog = modelsData?.catalog ?? {};
  const overrides = modelsData?.overrides ?? {};

  const byUid = new Map<string, EffectiveModelItem>();
  const grouped = new Map<string, EffectiveModelItem[]>();

  for (const ep of endpoints) {
    if (ep.enabled !== false && ep.id) {
      grouped.set(ep.id, []);
    }
  }

  for (const [key, entry] of Object.entries(catalog)) {
    if (!entry) continue;
    const uid = entry.uid || key;
    const ov = overrides[uid];
    if (ov?.enabled === false) continue;
    const endpointId = entry.endpointId || uid.split('/')[0] || 'unknown';
    if (disabledEndpointIds.has(endpointId)) continue;

    const caps = {
      vision: Boolean(ov?.capabilities?.vision ?? entry.capabilities?.vision),
      tools: Boolean(ov?.capabilities?.tools ?? entry.capabilities?.tools),
      jsonMode: Boolean(ov?.capabilities?.jsonMode ?? entry.capabilities?.jsonMode),
      reasoning: Boolean(ov?.capabilities?.reasoning ?? entry.capabilities?.reasoning),
      embedding: Boolean(ov?.capabilities?.embedding ?? entry.capabilities?.embedding),
      decision: Boolean(ov?.capabilities?.decision ?? entry.capabilities?.decision),
    };

    const item: EffectiveModelItem = {
      uid,
      endpointId,
      modelId: entry.modelId || uid.slice(endpointId.length + 1) || uid,
      contextWindow: entry.contextWindow,
      // 目录默认参数 < 模型覆盖默认参数（与 llm-router 的参数优先级一致），仅用于展示/继承提示
      ...((entry.defaultParams || ov?.defaultParams)
        ? { defaultParams: { ...(entry.defaultParams ?? {}), ...(ov?.defaultParams ?? {}) } }
        : {}),
      capabilities: caps,
    };
    byUid.set(uid, item);

    if (filter?.vision && !caps.vision) continue;
    if (filter?.tools && !caps.tools) continue;
    if (filter?.embedding !== undefined && caps.embedding !== filter.embedding) continue;
    if (filter?.decision !== undefined && caps.decision !== filter.decision) continue;

    const list = grouped.get(endpointId) ?? [];
    list.push(item);
    grouped.set(endpointId, list);
  }

  const groups: Array<{ endpointId: string; protocol?: string; models: EffectiveModelItem[] }> = [];
  for (const [endpointId, models] of grouped.entries()) {
    if (models.length === 0) continue;
    models.sort((a, b) => a.modelId.localeCompare(b.modelId));
    groups.push({ endpointId, protocol: endpointProto.get(endpointId), models });
  }
  return { groups, byUid };
}

function CapabilityBadges({
  caps,
  contextWindow,
}: {
  caps: EffectiveModelItem['capabilities'];
  contextWindow?: number;
}) {
  const ctxText = formatContextWindow(contextWindow);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {ctxText && (
        <Badge variant="outline" size="xs" className="font-mono">
          {ctxText}
        </Badge>
      )}
      {caps.vision && (
        <Badge variant="info" size="xs">
          Vision
        </Badge>
      )}
      {caps.tools && (
        <Badge variant="secondary" size="xs">
          Tools
        </Badge>
      )}
      {caps.reasoning && (
        <Badge variant="warning" size="xs">
          Reasoning
        </Badge>
      )}
      {caps.jsonMode && (
        <Badge variant="outline" size="xs">
          JSON
        </Badge>
      )}
      {caps.embedding && (
        <Badge variant="success" size="xs">
          Embed
        </Badge>
      )}
      {caps.decision && (
        <Badge variant="warning" size="xs">
          决策模型
        </Badge>
      )}
    </span>
  );
}

/** 思考程度的通用快捷档（provider-specific：其他档位可在输入框自定义）。 */
export const REASONING_EFFORT_PRESETS = ['low', 'medium', 'high'] as const;
/** 与后端 models-store 校验保持一致：思考程度最多 32 字符。 */
export const MAX_REASONING_EFFORT_LENGTH = 32;

export interface ReasoningEffortPickerProps {
  value?: string;
  onChange: (next: string | undefined) => void;
  className?: string;
  /** value 为空时展示的继承提示（例如「继承模型目录默认 high」）。 */
  inheritedHint?: string;
}

/**
 * 思考程度选择器（AstrBot 式）：low/medium/high 快捷档 + 自定义输入。
 *
 * `reasoningEffort` 在 contracts 里是 provider-specific 字符串（OpenAI 支持
 * minimal/none，Anthropic 用 low/medium/high 映射推理预算，自建网关可能自定义），
 * 所以这里不做白名单，只限制非空与 ≤32 字符（与后端校验一致）。
 */
export function ReasoningEffortPicker({
  value,
  onChange,
  className,
  inheritedHint,
}: ReasoningEffortPickerProps) {
  const current = value ?? '';
  const presetLabels: Record<(typeof REASONING_EFFORT_PRESETS)[number], string> = {
    low: 'low 快速',
    medium: 'medium 均衡',
    high: 'high 深入',
  };
  return (
    <div className={cn('space-y-1', className)}>
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="思考程度快捷档">
        <button
          type="button"
          onClick={() => onChange(undefined)}
          aria-pressed={current === ''}
          className={cn(
            'rounded-md border px-2 py-1 text-[12px] font-medium transition-colors cursor-pointer',
            current === ''
              ? 'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
              : 'border-zinc-200 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100',
          )}
        >
          默认
        </button>
        {REASONING_EFFORT_PRESETS.map((preset) => {
          const active = current === preset;
          return (
            <button
              key={preset}
              type="button"
              onClick={() => onChange(preset)}
              aria-pressed={active}
              className={cn(
                'rounded-md border px-2 py-1 text-[12px] font-medium transition-colors cursor-pointer',
                active
                  ? 'border-zinc-900 bg-zinc-900 text-zinc-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
                  : 'border-zinc-200 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100',
              )}
            >
              {presetLabels[preset]}
            </button>
          );
        })}
      </div>
      <Input
        inputSize="sm"
        value={current}
        maxLength={MAX_REASONING_EFFORT_LENGTH}
        placeholder="或自定义档位（如 minimal / none / ultra，最多 32 字符）"
        aria-label="自定义思考程度"
        className="font-mono"
        onChange={(event) => {
          const next = event.target.value;
          onChange(next.trim() === '' ? undefined : next);
        }}
        onBlur={(event) => {
          const trimmed = event.target.value.trim();
          if (trimmed !== event.target.value) onChange(trimmed === '' ? undefined : trimmed);
        }}
      />
      <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
        {current ? `当前档位：${current}` : (inheritedHint ?? '留空 = 继承模型目录/角色默认')}
        。low/medium/high 是通用快捷档；不同服务商可能支持其他档位（如 minimal、none），仅对支持思考的模型生效。
      </p>
    </div>
  );
}

export function ModelPicker({
  value,
  onChange,
  modelsData,
  filter,
  placeholder = '选择模型或手动输入 endpointId/modelId',
  showParams = true,
  disabled = false,
  className,
}: ModelPickerProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [paramsOpen, setParamsOpen] = React.useState(false);

  const currentUid = value?.uid ?? '';
  const currentParams: ModelCallParams = (value?.params ?? {}) as ModelCallParams;
  const hasCustomParams =
    currentParams.temperature !== undefined ||
    currentParams.maxTokens !== undefined ||
    currentParams.topP !== undefined ||
    currentParams.reasoningEffort !== undefined;

  const { groups, byUid } = React.useMemo(
    () => getEffectiveModelList(modelsData, filter),
    [modelsData, filter?.vision, filter?.tools, filter?.embedding],
  );

  const selectedEntry = currentUid ? byUid.get(currentUid) : undefined;

  const filteredGroups = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((g) => ({
        ...g,
        models: g.models.filter(
          (m) =>
            m.uid.toLowerCase().includes(q) ||
            m.modelId.toLowerCase().includes(q) ||
            m.endpointId.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.models.length > 0);
  }, [groups, query]);

  const emitChange = (nextUid: string, nextParams?: ModelCallParams) => {
    const cleaned: Record<string, any> = {};
    if (nextParams) {
      if (typeof nextParams.temperature === 'number' && Number.isFinite(nextParams.temperature)) {
        cleaned.temperature = nextParams.temperature;
      }
      if (typeof nextParams.maxTokens === 'number' && Number.isFinite(nextParams.maxTokens) && nextParams.maxTokens > 0) {
        cleaned.maxTokens = Math.floor(nextParams.maxTokens);
      }
      if (typeof nextParams.topP === 'number' && Number.isFinite(nextParams.topP)) {
        cleaned.topP = nextParams.topP;
      }
      if (nextParams.reasoningEffort) {
        cleaned.reasoningEffort = nextParams.reasoningEffort;
      }
    }
    onChange({
      uid: nextUid,
      ...(Object.keys(cleaned).length > 0 ? { params: cleaned } : {}),
    });
  };

  const updateParam = <K extends keyof ModelCallParams>(key: K, val: ModelCallParams[K] | undefined) => {
    const next: ModelCallParams = { ...currentParams };
    if (val === undefined) {
      delete next[key];
    } else {
      next[key] = val;
    }
    emitChange(currentUid, next);
  };

  const selectModel = (uid: string) => {
    emitChange(uid, currentParams);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex items-center gap-1.5">
        <Popover.Root open={open} onOpenChange={setOpen}>
          <Popover.Trigger
            disabled={disabled}
            className={cn(
              fieldBaseClass,
              'flex h-9 flex-1 items-center justify-between gap-2 px-3 text-left text-[13px] cursor-pointer',
              !currentUid && 'text-zinc-400 dark:text-zinc-500',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Cpu className="size-3.5 shrink-0 text-zinc-400" />
              {currentUid ? (
                <span className="truncate font-mono text-zinc-900 dark:text-zinc-100">
                  {currentUid}
                </span>
              ) : (
                <span className="truncate">{placeholder}</span>
              )}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {selectedEntry && (
                <span className="hidden sm:inline-flex">
                  <CapabilityBadges
                    caps={selectedEntry.capabilities}
                    contextWindow={selectedEntry.contextWindow}
                  />
                </span>
              )}
              <ChevronDown className="size-3.5 text-zinc-400" />
            </span>
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner align="start" sideOffset={6} className="z-50">
              <Popover.Popup className="coss-popup-transition w-[min(92vw,420px)] rounded-xl border border-black/[0.08] bg-white p-2 shadow-[0_16px_40px_-8px_rgba(9,9,11,0.18)] outline-none dark:border-white/[0.1] dark:bg-zinc-900 dark:shadow-[0_16px_40px_-8px_rgba(0,0,0,0.72)]">
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && query.trim()) {
                        e.preventDefault();
                        selectModel(query.trim());
                      }
                    }}
                    placeholder="搜索已发现模型，或输入自定义 endpoint/model..."
                    autoFocus
                    className={cn(fieldBaseClass, 'h-8 pl-8 pr-2.5 text-[13px] font-mono')}
                  />
                </div>

                <div className="max-h-64 overflow-y-auto space-y-2 pr-0.5">
                  {query.trim() && !byUid.has(query.trim()) && (
                    <button
                      type="button"
                      onClick={() => selectModel(query.trim())}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-2.5 py-2 text-left text-[13px] hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800/50 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      <span className="truncate">
                        使用自定义模型 UID:{' '}
                        <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                          {query.trim()}
                        </span>
                      </span>
                      <Badge variant="info" size="xs">
                        手动输入
                      </Badge>
                    </button>
                  )}

                  {filteredGroups.length === 0 ? (
                    <div className="py-6 text-center text-[13px] text-zinc-400">
                      {groups.length === 0
                        ? '尚未发现模型。请先在「模型提供商」探测端点，或直接上方输入 endpointId/modelId 并回车。'
                        : '无匹配模型，按回车可直接使用当前输入的自定义 UID'}
                    </div>
                  ) : (
                    filteredGroups.map((group) => (
                      <div key={group.endpointId} className="space-y-0.5">
                        <div className="flex items-center justify-between px-2 py-1 text-[12px] font-semibold uppercase tracking-wider text-zinc-400">
                          <span>{group.endpointId}</span>
                          {group.protocol && <span className="font-mono">{group.protocol}</span>}
                        </div>
                        {group.models.map((m) => {
                          const isSelected = m.uid === currentUid;
                          return (
                            <button
                              key={m.uid}
                              type="button"
                              onClick={() => selectModel(m.uid)}
                              className={cn(
                                'flex w-full flex-col gap-1 rounded-lg px-2.5 py-1.5 text-left transition-colors cursor-pointer',
                                isSelected
                                  ? 'bg-zinc-900/6 text-zinc-950 dark:bg-zinc-100/10 dark:text-zinc-50'
                                  : 'hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono text-[13px] font-medium">
                                  {m.modelId}
                                </span>
                                {isSelected && (
                                  <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                )}
                              </div>
                              <CapabilityBadges
                                caps={m.capabilities}
                                contextWindow={m.contextWindow}
                              />
                              {m.defaultParams?.reasoningEffort && (
                                <span className="text-[12px] text-zinc-400">
                                  默认思考：{m.defaultParams.reasoningEffort}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    ))
                  )}
                </div>

                {currentUid && (
                  <div className="mt-2 flex items-center justify-between border-t border-zinc-100 pt-2 dark:border-zinc-800">
                    <span className="text-[12px] text-zinc-400 truncate font-mono">{currentUid}</span>
                    <button
                      type="button"
                      onClick={() => selectModel('')}
                      className="text-[12px] text-zinc-500 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                    >
                      清空选择
                    </button>
                  </div>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        {currentUid && !disabled && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => emitChange('', currentParams)}
            title="清空模型"
            className="h-9 w-8 text-zinc-400 hover:text-zinc-700"
          >
            <X className="size-3.5" />
          </Button>
        )}

        {showParams && (
          <Button
            variant={paramsOpen || hasCustomParams ? 'secondary' : 'outline'}
            size="sm"
            disabled={disabled}
            onClick={() => setParamsOpen((v) => !v)}
            className="h-9 gap-1.5 px-2.5 text-[13px]"
            title="微调模型推理参数"
          >
            <SlidersHorizontal className="size-3.5" />
            <span className="hidden sm:inline">参数</span>
            {hasCustomParams && <span className="size-1.5 rounded-full bg-blue-500" />}
          </Button>
        )}
      </div>

      {showParams && paramsOpen && (
        <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/75 p-3 space-y-3 text-[13px] dark:border-zinc-800 dark:bg-zinc-950/60">
          <div className="flex items-center justify-between">
            <span className="font-medium text-zinc-700 dark:text-zinc-300">模型推理参数微调</span>
            {hasCustomParams && (
              <button
                type="button"
                onClick={() => emitChange(currentUid, undefined)}
                className="inline-flex items-center gap-1 text-[12px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
              >
                <RotateCcw className="size-3" />
                重置默认
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {/* Reasoning Effort：快捷档 + 自定义档位（provider-specific 字符串） */}
            <div className="space-y-1 sm:col-span-2">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">思考程度（reasoningEffort）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.reasoningEffort
                    ?? (selectedEntry?.defaultParams?.reasoningEffort
                      ? `继承默认 ${selectedEntry.defaultParams.reasoningEffort}`
                      : '默认')}
                </span>
              </div>
              <ReasoningEffortPicker
                value={currentParams.reasoningEffort}
                onChange={(next) => updateParam('reasoningEffort', next)}
                inheritedHint={
                  selectedEntry?.defaultParams?.reasoningEffort
                    ? `留空 = 继承模型目录默认 ${selectedEntry.defaultParams.reasoningEffort}`
                    : '留空 = 继承模型目录/角色默认'
                }
              />
            </div>

            {/* Temperature */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">Temperature（温度）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.temperature ?? '默认'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Slider
                  min={0}
                  max={2}
                  step={0.05}
                  value={currentParams.temperature ?? 0.7}
                  onValueChange={(v) => updateParam('temperature', Number(v.toFixed(2)))}
                  className="flex-1"
                />
                <Input
                  type="number"
                  inputSize="sm"
                  min={0}
                  max={2}
                  step={0.05}
                  placeholder="默认"
                  value={currentParams.temperature ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    updateParam('temperature', raw === '' ? undefined : Number(raw));
                  }}
                  className="w-18 font-mono"
                />
              </div>
            </div>

            {/* Top P */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">Top P（核采样）</span>
                <span className="font-mono text-zinc-800 dark:text-zinc-200">
                  {currentParams.topP ?? '默认'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Slider
                  min={0}
                  max={1}
                  step={0.05}
                  value={currentParams.topP ?? 1}
                  onValueChange={(v) => updateParam('topP', Number(v.toFixed(2)))}
                  className="flex-1"
                />
                <Input
                  type="number"
                  inputSize="sm"
                  min={0}
                  max={1}
                  step={0.05}
                  placeholder="默认"
                  value={currentParams.topP ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    updateParam('topP', raw === '' ? undefined : Number(raw));
                  }}
                  className="w-18 font-mono"
                />
              </div>
            </div>

            {/* 最大输出长度 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[12px]">
                <span className="text-zinc-500">最大输出长度</span>
                <div className="flex gap-1">
                  {[1024, 2048, 4096, 8192].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => updateParam('maxTokens', preset)}
                      className={cn(
                        'rounded px-1.5 py-0.5 font-mono text-[12px] transition-colors cursor-pointer',
                        currentParams.maxTokens === preset
                          ? 'bg-zinc-900 text-zinc-50 dark:bg-zinc-100 dark:text-zinc-950'
                          : 'bg-zinc-200/70 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-400',
                      )}
                    >
                      {preset / 1024}k
                    </button>
                  ))}
                </div>
              </div>
              <Input
                type="number"
                inputSize="sm"
                min={64}
                step={256}
                placeholder="默认 (如 2048)"
                value={currentParams.maxTokens ?? ''}
                onChange={(e) => {
                  const raw = e.target.value;
                  updateParam('maxTokens', raw === '' ? undefined : Number(raw));
                }}
                className="font-mono"
              />
            </div>

          </div>
        </div>
      )}
    </div>
  );
}

function PersonaFieldPicker({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const [options, setOptions] = React.useState<Array<{ id: string; name: string }>>([]);
  const [loaded, setLoaded] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    api<{ personas?: Array<{ id?: string; name?: string }> }>('GET', '/api/ext/ext-persona-evolve/personas')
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
  const [scopes, setScopes] = React.useState<Array<{ scopeKey: string; atoms?: number }>>([]);
  const [customInput, setCustomInput] = React.useState('');

  React.useEffect(() => {
    let active = true;
    api<{ scopes?: Array<{ scopeKey?: string; atoms?: number }> }>('GET', '/api/cognitive/scopes')
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.scopes)
          ? res.scopes
              .filter((item): item is { scopeKey: string; atoms?: number } => typeof item?.scopeKey === 'string' && Boolean(item.scopeKey))
          : [];
        setScopes(list);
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
              className="inline-flex items-center gap-1 rounded-md border border-teal-300/70 bg-teal-50 px-2 py-0.5 font-mono text-[12px] text-teal-800 dark:border-teal-800/70 dark:bg-teal-950/50 dark:text-teal-300"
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
        <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-black/[0.08] p-2 dark:border-white/[0.08]">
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
                    ? 'border-teal-500 bg-teal-50 text-teal-800 dark:border-teal-400 dark:bg-teal-950/60 dark:text-teal-200'
                    : 'border-black/[0.08] text-zinc-600 hover:bg-zinc-100 dark:border-white/[0.1] dark:text-zinc-300 dark:hover:bg-zinc-800',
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
  value: Record<string, any>;
  onChange: (next: Record<string, any>) => void;
  modelsData: ModelsPayload;
  columns?: 1 | 2;
  /** 配置中心实时搜索：只渲染命中的字段并高亮关键词。 */
  filterTerm?: string;
}

export function SchemaForm({ schema, value, onChange, modelsData, columns = 1, filterTerm = '' }: SchemaFormProps) {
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
  const updateField = (key: string, nextVal: unknown) => {
    onChange({ ...value, [key]: nextVal });
  };

  const renderField = (key: string, field: SchemaField) => {
    const val = value[key] !== undefined ? value[key] : field.default;

    if (field.type === 'boolean') {
      return (
        <div
          key={key}
          className={cn(
            'group flex items-start justify-between gap-4 transition-colors',
            columns === 1
              ? 'py-3 first:pt-0 last:pb-0'
              : 'rounded-[10px] border border-black/[0.07] bg-black/[0.015] px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.02]',
          )}
        >
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
              <span>{highlight(String(field.label ?? ''))}</span>
              <span
                className={cn(
                  'rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[11px] text-zinc-400 transition-opacity dark:bg-white/[0.06] dark:text-zinc-500',
                  term ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                )}
              >
                {highlight(key)}
              </span>
            </div>
            {field.help && <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">{highlight(String(field.help))}</p>}
          </div>
          <Switch checked={Boolean(val)} onCheckedChange={(checked) => updateField(key, checked)} />
        </div>
      );
    }

    return (
      <div
        key={key}
        className={cn('group space-y-1.5', columns === 1 && 'py-3 first:pt-0 last:pb-0')}
      >
        <div className="flex items-center justify-between gap-2">
          <label className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-slate-800 dark:text-slate-200">
            <span>{highlight(String(field.label ?? ''))}</span>
            <span
              className={cn(
                'rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] font-normal text-slate-400 transition-opacity dark:bg-slate-800/80 dark:text-slate-500',
                term ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
              )}
            >
              {highlight(key)}
            </span>
          </label>
        </div>
        {field.help && <p className="text-[12px] leading-relaxed text-slate-500 dark:text-slate-400">{highlight(String(field.help))}</p>}

        {field.type === 'textarea' ? (
          <Textarea
            rows={4}
            value={typeof val === 'string' ? val : ''}
            onChange={(e) => updateField(key, e.target.value)}
            className="text-[13px]"
          />
        ) : field.type === 'string[]' ? (
          <Textarea
            rows={3}
            placeholder="每行一项"
            value={Array.isArray(val) ? val.join('\n') : ''}
            onChange={(e) =>
              updateField(
                key,
                e.target.value
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              )
            }
            className="text-[13px] font-mono"
          />
        ) : field.type === 'select' ? (
          <Select
            selectSize="sm"
            value={typeof val === 'string' ? val : field.options[0] ?? ''}
            onChange={(e) => updateField(key, e.target.value)}
            options={field.options.map((opt, idx) => ({
              value: opt,
              label: field.labels?.[idx] || opt,
            }))}
          />
        ) : field.type === 'number' ? (
          <div className="flex items-center gap-3">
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
              value={val ?? ''}
              onChange={(e) => {
                const raw = e.target.value;
                updateField(key, raw === '' ? undefined : Number(raw));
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
            value={typeof val === 'string' ? val : ''}
            onChange={(e) => updateField(key, e.target.value)}
          />
        )}
      </div>
    );
  };

  const fieldsClassName = cn(
    columns === 2
      ? 'grid grid-cols-1 gap-4 md:grid-cols-2'
      : 'flex flex-col divide-y divide-black/[0.06] dark:divide-white/[0.06]',
  );

  return (
    <div className="space-y-5">
      {entries.length === 0 ? (
        <p className="rounded-xl border border-dashed border-zinc-200 px-4 py-6 text-center text-[13px] text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          没有匹配「{filterTerm}」的配置项，换个关键词试试。
        </p>
      ) : (
        [...groupedEntries.entries()].map(([group, items]) => (
          <section key={group || '__default'} className="space-y-1">
            {group && (
              <div className="flex items-center gap-2 pb-1">
                <h3 className="text-[12px] font-semibold tracking-wide text-zinc-500 dark:text-zinc-400">
                  {highlight(group)}
                </h3>
                <span className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-400 dark:bg-white/[0.06] dark:text-zinc-500">
                  {items.length}
                </span>
                <span className="h-px flex-1 bg-black/[0.06] dark:bg-white/[0.07]" />
              </div>
            )}
            <div className={fieldsClassName}>
              {items.map(([key, field]) => renderField(key, field))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
