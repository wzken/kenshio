import * as React from 'react';
import { AlertOctagon, ChevronDown, RefreshCw, LayoutDashboard } from 'lucide-react';
import { Button } from './ui/coss';

export interface ViewErrorBoundaryProps {
  children: React.ReactNode;
  /** 当前视图标识；变化时自动复位错误态（切页后不再锁死在同一张报错卡）。 */
  resetKey?: string;
  /** 返回总览（外壳注入）。 */
  onBackToOverview?: () => void;
  /** 额外错误回调（用于把现场记到控制台/日志）。 */
  onError?: (error: Error) => void;
}

interface ViewErrorBoundaryState {
  error: Error | null;
  resetKey: string | undefined;
  attempt: number;
}

/**
 * 视图级错误边界：任何懒加载视图（工作记忆 / 决策链路 / 模型页…）渲染期抛错时，
 * 用它替换掉整块工作区，展示可读中文原因与「重试 / 返回总览」出口。
 *
 * 设计要点：
 * - 绝不允许静默白屏：错误必须变成一张可操作的卡片，并把原始堆栈折叠进「技术细节」。
 * - `resetKey` 变化自动复位：切到别的二级 Tab 时不需要用户手动点重试。
 * - 「重试」通过递增内部 key 强制卸载重挂子树，能救回 echarts / ReactFlow 这类
 *   一次性初始化失败的画布，而不必刷新整个控制台。
 */
export class ViewErrorBoundary extends React.Component<
  ViewErrorBoundaryProps,
  ViewErrorBoundaryState
> {
  state: ViewErrorBoundaryState = { error: null, resetKey: this.props.resetKey, attempt: 0 };

  static getDerivedStateFromError(error: Error): Partial<ViewErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: ViewErrorBoundaryProps,
    state: ViewErrorBoundaryState,
  ): Partial<ViewErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { resetKey: props.resetKey, error: null, attempt: 0 };
    }
    return null;
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // 保留完整现场，便于「实时日志 / 控制台」里定位是哪个视图崩的。
    console.error('[kenshio] view crashed:', error, info.componentStack);
    this.props.onError?.(error);
  }

  private retry = (): void => {
    this.setState((prev) => ({ error: null, attempt: prev.attempt + 1 }));
  };

  /** 返回总览时先复位本边界；随后外壳切换路由会再触发一次 resetKey 复位。 */
  private backToOverview = (): void => {
    this.setState({ error: null });
    this.props.onBackToOverview?.();
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) {
      // key 递增 = 强制子树重新挂载并重新执行一次懒加载/画布初始化。
      return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>;
    }
    const message = (error.message || '').trim();
    return (
      <div className="mx-auto flex max-w-2xl flex-col gap-4 py-10">
        <div className="kenshio-surface rounded-[16px] px-5 py-5">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-950/50 dark:text-rose-300">
              <AlertOctagon className="size-4.5" />
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <h2 className="text-[15px] font-semibold text-zinc-950 dark:text-zinc-50">
                这个页面渲染失败了
              </h2>
              <p className="text-[13px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                当前视图在渲染时抛出异常，已停止刷新以避免整页白屏。可以先点「重试」重新挂载；
                如果反复失败，请返回总览，到「数据与日志」查看报错详情后再回来。
              </p>
              {message && (
                <p className="rounded-lg border border-rose-200/80 bg-rose-50/70 px-2.5 py-1.5 font-mono text-[12px] leading-relaxed text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/35 dark:text-rose-200">
                  {message}
                </p>
              )}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button variant="brand" size="sm" onClick={this.retry}>
              <RefreshCw className="size-3.5" />
              重试
            </Button>
            {this.props.onBackToOverview && (
              <Button variant="outline" size="sm" onClick={this.backToOverview}>
                <LayoutDashboard className="size-3.5" />
                返回总览
              </Button>
            )}
          </div>

          <details className="mt-4 rounded-xl border border-black/[0.07] bg-black/[0.02] px-3 py-2 dark:border-white/[0.08] dark:bg-white/[0.03]">
            <summary className="flex cursor-pointer select-none items-center gap-1.5 text-[12px] font-medium text-zinc-500 dark:text-zinc-400">
              <ChevronDown className="size-3.5" />
              技术细节（组件堆栈）
            </summary>
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-zinc-600 dark:text-zinc-300">
              {error.stack || message || '没有可用的堆栈信息'}
            </pre>
          </details>
        </div>
      </div>
    );
  }
}
