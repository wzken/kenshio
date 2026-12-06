import { toast as sonnerToast } from 'sonner';

export type ToastKind = 'success' | 'error' | 'info';

/** 统一经由全局 Sonner 显示通知。 */
export function emitToast(text: string, kind: ToastKind = 'info'): void {
  if (kind === 'error') {
    sonnerToast.error(text, { duration: 4200 });
  } else if (kind === 'success') {
    sonnerToast.success(text, { duration: 2800 });
  } else {
    sonnerToast(text, { duration: 3000 });
  }
}
