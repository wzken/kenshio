import * as React from 'react';
import { toast as sonnerToast } from 'sonner';

export type ToastKind = 'success' | 'error' | 'info';
export interface ToastMessage { id: number; text: string; kind: ToastKind }

/** 统一经由 sonner 输出桌面级通知反馈；保留原签名以便全站平滑复用。 */
export function emitToast(text: string, kind: ToastKind = 'info'): void {
  if (kind === 'error') {
    sonnerToast.error(text, { duration: 4200 });
  } else if (kind === 'success') {
    sonnerToast.success(text, { duration: 2800 });
  } else {
    sonnerToast(text, { duration: 3000 });
  }
}

export function useToast() {
  const showToast = React.useCallback((text: string, kind: ToastKind = 'info') => {
    emitToast(text, kind);
  }, []);
  return { toast: null as ToastMessage | null, showToast };
}

/** 已统一收口至全局 sonner Toaster，保留空组件导出兼容既有调用点。 */
export function InlineToast(_props: { toast: ToastMessage | null }) {
  return null;
}
