import * as React from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Menu } from '@base-ui/react/menu';
import { Slider as BaseSlider } from '@base-ui/react/slider';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { Tooltip } from '@base-ui/react/tooltip';
import { cva, type VariantProps } from 'class-variance-authority';
import { Eye, EyeOff, HelpCircle, Loader2, X } from 'lucide-react';
import { cn } from '../../lib/utils';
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

export const fieldBaseClass =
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

