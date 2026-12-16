import { isTauriRuntime } from '@/lib/tauri';
import type { PgsEngineInfo } from '../lib/api';

export const MKVTOOL_DOWNLOAD_URL =
  'https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4';

interface MkvtoolHelpProps {
  info: PgsEngineInfo | null | undefined;
  className?: string;
}

/**
 * 仅在 mkvtool 不可用时渲染的排障指引。
 *
 * 关键是把「文件不存在」和「找到但运行出错」拆成两种完全不同的提示：
 * 前者给下载与放置指引，后者给权限 / 杀毒 / 损坏 / 架构排查，避免用户反复下载。
 */
export function MkvtoolHelp({ info, className = '' }: MkvtoolHelpProps) {
  if (!info || info.available) return null;

  const isDesktop = isTauriRuntime();

  if (info.reasonCode === 'not_found') {
    return (
      <div
        className={`rounded-md border border-accent/35 bg-accent-dim/20 px-3 py-2 text-[0.72rem] leading-relaxed text-fg-dim ${className}`}
      >
        <p className="font-semibold text-accent">未找到 mkvtool 引擎文件</p>
        {isDesktop ? (
          <>
            <p className="mt-1">
              请从{' '}
              <a
                href={MKVTOOL_DOWNLOAD_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent underline underline-offset-2"
              >
                MkvAutoSubset v5.6.4 官方 Release
              </a>{' '}
              下载后放到应用所在目录、其 <code className="font-mono">bin/</code> 子目录，或加入系统{' '}
              <code className="font-mono">PATH</code>：
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>
                Windows 下载 <code className="font-mono">mkvtool-windows-amd64.exe</code>，可保持原名或改为{' '}
                <code className="font-mono">mkvtool.exe</code>；
              </li>
              <li>
                放好后点击「重新检测」；桌面版使用本机 mkvtool，无需 Docker 容器。
              </li>
            </ul>
          </>
        ) : (
          <>
            <p className="mt-1">
              请从{' '}
              <a
                href={MKVTOOL_DOWNLOAD_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent underline underline-offset-2"
              >
                MkvAutoSubset v5.6.4 官方 Release
              </a>{' '}
              下载后放到项目 <code className="font-mono">bin/</code> 目录：
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>
                Windows 下载 <code className="font-mono">mkvtool-windows-amd64.exe</code>，可保持原名或改为{' '}
                <code className="font-mono">mkvtool.exe</code>；
              </li>
              <li>
                放好后点击「重新检测」；Docker 部署镜像已默认内置，无需手动放置。
              </li>
            </ul>
          </>
        )}
      </div>
    );
  }

  if (info.reasonCode === 'exec_failed' || info.reasonCode === 'timeout') {
    const timedOut = info.reasonCode === 'timeout';
    return (
      <div
        className={`rounded-md border border-danger/40 bg-danger-dim/25 px-3 py-2 text-[0.72rem] leading-relaxed text-fg-dim ${className}`}
      >
        <p className="font-semibold text-danger-strong">
          {timedOut ? '已找到 mkvtool，但探测超时' : '已找到 mkvtool，但运行出错'}
        </p>
        <p className="mt-1">
          这不是文件缺失。常见原因：可执行文件没有执行权限、被杀毒软件拦截或隔离、文件下载损坏、架构与系统不匹配（amd64 / arm64）。
        </p>
        {info.reasonDetail && (
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded border border-line-soft bg-panel/60 p-2 font-mono text-[0.68rem] text-fg-faint">
            {info.reasonDetail}
          </pre>
        )}
      </div>
    );
  }

  return null;
}
