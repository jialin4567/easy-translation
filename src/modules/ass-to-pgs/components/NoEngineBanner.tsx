import type { PgsEngineInfo } from '../lib/api';
import { MkvtoolHelp } from './MkvtoolHelp';

export type NoEngineKind = 'no-engine' | 'fetch-failed' | 'not-found';

export interface NoEngineBannerProps {
  kind: NoEngineKind;
  message?: string | null;
  retrying?: boolean;
  onRetry: () => void;
  /** 不可用的 mkvtool 能力信息，用于显示「未找到 / 运行出错」的针对性指引。 */
  mkvtool?: PgsEngineInfo | null;
}

const TITLES: Record<NoEngineKind, string> = {
  'no-engine': '未检测到可用的 ASS → PGS 渲染引擎',
  'fetch-failed': '无法获取渲染服务能力',
  'not-found': '渲染服务尚未部署',
};

const DESCRIPTIONS: Record<NoEngineKind, string> = {
  'no-engine':
    '服务端已响应，但 mkvtool 与 ass2bdnxml 都不可用。第 1–3 步的清理 / 翻译 / ASS 导出不受影响。',
  'fetch-failed':
    '请求 /api/pgs/capabilities 失败，可能是网络或服务进程异常。第 1–3 步不受影响。',
  'not-found':
    '/api/pgs/capabilities 返回 404，说明 PGS 渲染 API 尚未随容器部署。第 1–3 步不受影响。',
};

export function NoEngineBanner({
  kind,
  message,
  retrying = false,
  onRetry,
  mkvtool,
}: NoEngineBannerProps) {
  return (
    <div
      role="alert"
      className="mb-3 shrink-0 rounded-lg border border-danger/40 bg-danger-dim/35 px-4 py-3 text-[0.8125rem] leading-relaxed text-fg"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-semibold text-danger-strong">
            <span aria-hidden="true">▲</span>
            <span>{TITLES[kind]}</span>
          </div>
          <p className="mt-1 text-fg-dim">{DESCRIPTIONS[kind]}</p>
          {kind === 'fetch-failed' && message && (
            <p className="mt-1 font-mono text-[0.75rem] text-fg-faint">{message}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="shrink-0 rounded-md border border-danger/45 bg-danger-dim/60 px-3 py-1 text-[0.75rem] font-semibold text-danger-strong transition-colors enabled:hover:bg-danger-dim disabled:cursor-not-allowed disabled:opacity-50"
        >
          {retrying ? '检测中…' : '重新检测'}
        </button>
      </div>

      {kind === 'no-engine' && <MkvtoolHelp info={mkvtool} className="mt-2" />}

      <details className="mt-2 rounded-md border border-line-soft bg-panel/60 px-3 py-2">
        <summary className="cursor-pointer text-[0.75rem] font-medium text-fg-dim">
          Docker 部署说明
        </summary>
        <div className="mt-2 space-y-1.5 font-mono text-[0.72rem] text-fg-faint">
          <p>在 .env / compose 中启用 PGS 渲染依赖，然后重建容器：</p>
          <p className="break-all">PGS_ENABLED_ENGINES=mkvtool</p>
          <p className="break-all">docker compose build &amp;&amp; docker compose up -d</p>
          <p>
            若使用自定义镜像，请确认已安装 mkvtool（MkvAutoSubset）或 ass2bdnxml，并暴露 /api/pgs 路由。
          </p>
        </div>
      </details>
    </div>
  );
}
