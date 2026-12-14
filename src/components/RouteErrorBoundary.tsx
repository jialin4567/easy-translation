import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

interface RouteErrorBoundaryProps {
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  error: Error | null;
}

/**
 * 替代原 App Router 的 error.tsx：捕获子路由渲染期异常，
 * 允许用户重试本页或安全返回上一步。
 */
export class RouteErrorBoundary extends Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  state: RouteErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): RouteErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[RouteErrorBoundary]', error, info.componentStack);
  }

  reset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 py-10">
        <div className="w-full max-w-[560px] rounded-2xl border border-danger/40 bg-panel p-6">
          <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-danger-strong">
            <span aria-hidden="true">▲</span>
            <span>ASS 转 PGS 页面发生错误</span>
          </div>
          <p className="mt-2 text-[0.8125rem] leading-relaxed text-fg-dim">
            第 1–3 步的清理 / 翻译 / ASS 导出不受影响，可安全返回后继续。
          </p>
          <p className="mt-2 break-all rounded-md border border-line-soft bg-bg px-2.5 py-1.5 font-mono text-[0.72rem] text-fg-faint">
            {error.message}
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={this.reset}
              className="rounded-md border border-accent/60 bg-accent-dim/55 px-3 py-1.5 text-[0.8125rem] font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-dim"
            >
              重试本页
            </button>
            <Link
              to="/srt-to-ass"
              className="rounded-md border border-line px-3 py-1.5 text-[0.8125rem] font-semibold text-fg-dim transition-colors hover:border-accent/60 hover:text-accent"
            >
              ← 返回第 3 步
            </Link>
          </div>
        </div>
      </div>
    );
  }
}
