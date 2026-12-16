'use client';

import { isTauriRuntime } from '@/lib/tauri';
import type { PgsCapabilities } from '../lib/api';
import { formatBytes, formatDurationLabel } from '../lib/format';
import type { CapabilityFailureKind, CapabilityStatus } from '../hooks/usePgsCapabilities';
import { MkvtoolHelp } from './MkvtoolHelp';

interface CapabilityPanelProps {
  status: CapabilityStatus;
  data: PgsCapabilities | null;
  failureKind: CapabilityFailureKind | null;
  message: string | null;
  retrying: boolean;
  onRetry: () => void;
}

function StatusBadge({ status, data }: { status: CapabilityStatus; data: PgsCapabilities | null }) {
  if (status === 'loading') {
    return (
      <span className="rounded-full border border-line bg-elevated px-2.5 py-0.5 text-[0.7rem] font-semibold text-fg-dim">
        … 检测中
      </span>
    );
  }
  if (status === 'error' || !data?.available) {
    return (
      <span className="rounded-full border border-danger/50 bg-danger-dim/60 px-2.5 py-0.5 text-[0.7rem] font-semibold text-danger-strong">
        ✕ 无引擎
      </span>
    );
  }
  return (
    <span className="rounded-full border border-ok/50 bg-ok-dim/70 px-2.5 py-0.5 text-[0.7rem] font-semibold text-ok-soft">
      ✓ 可用
    </span>
  );
}

export function CapabilityPanel({
  status,
  data,
  failureKind,
  message,
  retrying,
  onRetry,
}: CapabilityPanelProps) {
  const mkvtool = data?.engines.find((engine) => engine.id === 'mkvtool') ?? null;
  const isDesktop = isTauriRuntime();

  return (
    <section aria-labelledby="pgs-capability-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="pgs-capability-heading" className="text-[0.875rem] font-semibold text-fg compact:hidden">
          渲染服务
        </h2>
        <StatusBadge status={status} data={data} />
      </div>

      <div className="mt-2 text-[0.75rem] leading-relaxed text-fg-dim">
        {status === 'loading' ? (
          isDesktop ? '正在检测本机桌面版渲染引擎…' : '正在读取 /api/pgs/capabilities…'
        ) : status === 'error' ? (
          <span className="text-danger-strong">
            {failureKind === 'not-found'
              ? isDesktop
                ? '桌面版渲染引擎未就绪'
                : 'API 未部署（404）'
              : '检测失败'}
            {message ? `：${message}` : ''}
          </span>
        ) : data?.available ? (
          <>
            默认引擎：
            <span className="font-mono text-accent">{data.defaultEngine ?? '—'}</span>
          </>
        ) : mkvtool && mkvtool.reasonCode === 'not_found' ? (
          isDesktop
            ? '未找到本机桌面版渲染引擎 mkvtool，请检查其是否位于应用目录 / bin/ / 系统 PATH 后重新检测。'
            : '未找到 mkvtool 引擎文件，请按下方说明放置到 bin/ 后重新检测。'
        ) : mkvtool?.reasonCode === 'exec_failed' || mkvtool?.reasonCode === 'timeout' ? (
          'mkvtool 已找到但运行出错，请按下方说明排查权限 / 杀毒 / 文件完整性。'
        ) : (
          isDesktop
            ? '没有可用渲染引擎，请检查本机桌面版渲染引擎 mkvtool 是否位于应用目录 / bin/ / 系统 PATH。'
            : '没有可用渲染引擎，请查看顶部提示中的 Docker 说明。'
        )}
      </div>

      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        className="mt-2 w-full rounded-md border border-line bg-transparent px-3 py-1.5 text-[0.75rem] font-semibold text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        {retrying ? '检测中…' : '重新检测'}
      </button>

      {data && data.engines.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {data.engines.map((engine) => (
            <li
              key={engine.id}
              className="rounded-lg border border-line-soft bg-elevated/40 px-2.5 py-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[0.75rem] font-semibold text-fg">{engine.id}</span>
                <span
                  className={
                    engine.available
                      ? 'text-[0.7rem] font-semibold text-ok-soft'
                      : 'text-[0.7rem] font-semibold text-danger-strong'
                  }
                >
                  {engine.available ? '✓ 可用' : '✕ 不可用'}
                </span>
              </div>
              <div className="mt-0.5 truncate text-[0.7rem] text-fg-faint">
                {engine.label}
                {engine.version ? ` · ${engine.version}` : ''}
              </div>
              {!engine.available && engine.reason && (
                <div className="mt-1 text-[0.7rem] leading-relaxed text-fg-dim">{engine.reason}</div>
              )}
            </li>
          ))}
        </ul>
      )}

      <MkvtoolHelp info={mkvtool} className="mt-2" />

      {data && (
        <dl className="mt-3 space-y-1.5 border-t border-line-soft pt-3 text-[0.75rem] leading-relaxed">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-fg-faint">队列</dt>
            <dd className="text-right text-fg-dim">
              上限 {data.limits.maxQueueSize} · 并发 {data.limits.maxConcurrency}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-fg-faint">单文件上限</dt>
            <dd className="text-right text-fg-dim">{formatBytes(data.limits.maxAssBytes)}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-fg-faint">超时 / 产物保留</dt>
            <dd className="text-right text-fg-dim">
              {formatDurationLabel(data.limits.jobTimeoutMs)} /{' '}
              {formatDurationLabel(data.limits.jobTtlMs)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-fg-faint">任务记录保留</dt>
            <dd className="text-right text-fg-dim">
              {formatDurationLabel(data.limits.metadataTtlMs)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-fg-faint">字体池</dt>
            <dd className="text-right text-fg-dim">
              内置 {data.fonts.builtinCount} · 自定义 {data.fonts.customCount}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}
