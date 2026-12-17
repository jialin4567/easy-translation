import type { ReactNode } from 'react';

import { isTauriRuntime } from '@/lib/tauri';
import type { PgsEngineInfo } from '../lib/api';

export const MKVTOOL_DOWNLOAD_URL =
  'https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4';

interface MkvtoolHelpProps {
  info: PgsEngineInfo | null | undefined;
  className?: string;
}

function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono">{children}</code>;
}

function DownloadLink() {
  return (
    <a
      href={MKVTOOL_DOWNLOAD_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent underline underline-offset-2"
    >
      MkvAutoSubset v5.6.4 官方 Release
    </a>
  );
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
        <p className="mt-1">
          请从 <DownloadLink /> 下载后，放到
          {isDesktop ? (
            <>
              应用可执行文件同级目录（macOS 为 <Code>.app/Contents/MacOS</Code>）或其{' '}
              <Code>bin/</Code> 子目录
            </>
          ) : (
            <>
              服务进程工作目录或其 <Code>bin/</Code> 子目录
            </>
          )}
          ：
        </p>
        {!isDesktop && (
          <p className="mt-1">
            上述目录扫描仅在未配置 <Code>PGS_MKVTOOL_BIN</Code> / <Code>MKVTOOL_BIN</Code>{' '}
            显式覆盖时生效。
          </p>
        )}
        {isDesktop ? (
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            <li>
              Windows：<Code>mkvtool.exe</Code>、<Code>mkvtool-windows-amd64.exe</Code>（或{' '}
              <Code>mkvtool-windows-arm64.exe</Code>）；
            </li>
            <li>
              macOS：<Code>mkvtool-osx-arm64</Code>（Apple Silicon）、
              <Code>mkvtool-osx-amd64</Code>（Intel），或通用名 <Code>mkvtool</Code>；
            </li>
            <li>
              Linux：<Code>mkvtool</Code>、<Code>mkvtool-linux-amd64</Code>、
              <Code>mkvtool-linux-arm64</Code>。
            </li>
            <li>
              放入上述目录后直接点击「重新检测」即可免重启生效；仅上述目录内的文件变更会被热扫描，修改系统{' '}
              <Code>PATH</Code> 或显式设置 <Code>MKVTOOL_BIN</Code> /{' '}
              <Code>PGS_MKVTOOL_BIN</Code> 环境变量覆盖后仍需重启应用。
            </li>
            <li>
              若通过系统 <Code>PATH</Code> 查找，需使用裸文件名 <Code>mkvtool.exe</Code>（Windows）或{' '}
              <Code>mkvtool</Code>（macOS / Linux）。
            </li>
            <li>
              macOS / Linux 需确保文件具备可执行权限，请对实际下载的文件名执行{' '}
              <Code>chmod +x</Code>（例如 <Code>chmod +x mkvtool-osx-arm64</Code> 或{' '}
              <Code>chmod +x mkvtool</Code>）。
            </li>
          </ul>
        ) : (
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            <li>
              Windows 服务端：<Code>mkvtool.exe</Code>、<Code>mkvtool-windows-amd64.exe</Code>（或{' '}
              <Code>mkvtool-windows-arm64.exe</Code>）；
            </li>
            <li>
              Linux 服务端：<Code>mkvtool</Code>、<Code>mkvtool-linux-amd64</Code>、
              <Code>mkvtool-linux-arm64</Code>；
            </li>
            <li>
              Linux 需确保具备可执行权限（例如 <Code>chmod +x mkvtool-linux-amd64</Code>）；若通过{' '}
              <Code>PATH</Code> 调用，Windows 使用裸文件名 <Code>mkvtool.exe</Code>，Linux 使用{' '}
              <Code>mkvtool</Code>；
            </li>
            <li>上述目录放入后点击「重新检测」即可生效，无需重启；</li>
            <li>
              Docker 镜像默认通过环境变量{' '}
              <Code>PGS_MKVTOOL_BIN=/usr/local/bin/mkvtool</Code> 固定镜像内置路径；显式环境变量覆盖生效时会跳过项目{' '}
              <Code>bin/</Code> 扫描，无需重复放置。
            </li>
          </ul>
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
          这不是文件缺失。常见原因：macOS / Linux 未设置可执行权限（请对实际下载文件名执行{' '}
          <Code>chmod +x</Code>，例如 <Code>chmod +x mkvtool-osx-arm64</Code> 或{' '}
          <Code>chmod +x mkvtool</Code>）、被杀毒软件拦截或隔离、文件下载损坏、架构与系统不匹配（amd64 /
          arm64）。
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
