import { isTauriRuntime } from '@/lib/tauri';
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

const DESKTOP_TITLES: Record<NoEngineKind, string> = {
  'no-engine': '未检测到本机桌面版 ASS → PGS 渲染引擎',
  'fetch-failed': '无法获取本机桌面版渲染引擎能力',
  'not-found': '本机桌面版渲染引擎未就绪',
};

const DESKTOP_DESCRIPTIONS: Record<NoEngineKind, string> = {
  'no-engine':
    '本机桌面版已响应，但 mkvtool 与 ass2bdnxml 都不可用。请检查 mkvtool 是否位于应用目录 / bin/ / 系统 PATH。第 1–3 步的清理 / 翻译 / ASS 导出不受影响。',
  'fetch-failed':
    '检测本机桌面版渲染引擎失败，请确认 mkvtool 是否位于应用目录 / bin/ / 系统 PATH。第 1–3 步不受影响。',
  'not-found':
    '本机桌面版未找到可用的渲染引擎，请确认 mkvtool 是否位于应用目录 / bin/ / 系统 PATH。第 1–3 步不受影响。',
};

export function NoEngineBanner({
  kind,
  message,
  retrying = false,
  onRetry,
  mkvtool,
}: NoEngineBannerProps) {
  const isDesktop = isTauriRuntime();
  const title = isDesktop ? DESKTOP_TITLES[kind] : TITLES[kind];
  const description = isDesktop ? DESKTOP_DESCRIPTIONS[kind] : DESCRIPTIONS[kind];

  return (
    <div
      role="alert"
      className="mb-3 shrink-0 rounded-lg border border-danger/40 bg-danger-dim/35 px-4 py-3 text-[0.8125rem] leading-relaxed text-fg"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 font-semibold text-danger-strong">
            <span aria-hidden="true">▲</span>
            <span>{title}</span>
          </div>
          <p className="mt-1 text-fg-dim">{description}</p>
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

      {isDesktop ? (
        <details className="mt-2 rounded-md border border-line-soft bg-panel/60 px-3 py-2">
          <summary className="cursor-pointer text-[0.75rem] font-medium text-fg-dim">
            桌面版引擎说明
          </summary>
          <div className="mt-2 space-y-1.5 font-mono text-[0.72rem] text-fg-faint">
            <p>桌面版使用本机渲染引擎 mkvtool（MkvAutoSubset），无需 Docker 容器。</p>
            <p>请确认 mkvtool 可执行文件位于以下任一位置后点击「重新检测」：</p>
            <p>应用目录 / bin/ / 系统 PATH</p>
            <p>若刚替换过文件，请检查执行权限、杀毒软件拦截及文件完整性。</p>
          </div>
        </details>
      ) : (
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
      )}
    </div>
  );
}
