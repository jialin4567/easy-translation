'use client';

import type { PgsJobSnapshot } from '../lib/api';
import {
  formatArtifactExpiredMessage,
  formatBytes,
  formatDateTime,
  formatElapsed,
  formatFailureMessage,
  resolutionLabel,
  toEpochMs,
} from '../lib/format';

interface JobResultCardProps {
  snapshot: PgsJobSnapshot | null;
  now: number;
  fontPolicyLabel: string;
  downloading: boolean;
  onDownload: () => void;
  onRerender: () => void;
}

function ttlLabel(
  expiresAt: number | string | null,
  now: number,
): { expired: boolean; text: string } {
  const expires = toEpochMs(expiresAt);
  if (expires === null) return { expired: false, text: '—' };
  const remaining = expires - now;
  if (remaining <= 0) return { expired: true, text: '已过期' };
  const totalMinutes = Math.floor(remaining / 60000);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return { expired: false, text: `${hours} 时 ${minutes} 分后清理` };
  }
  if (totalMinutes >= 1) return { expired: false, text: `${totalMinutes} 分钟后清理` };
  return { expired: false, text: `${Math.max(1, Math.ceil(remaining / 1000))} 秒后清理` };
}

export function JobResultCard({
  snapshot,
  now,
  fontPolicyLabel,
  downloading,
  onDownload,
  onRerender,
}: JobResultCardProps) {
  if (!snapshot || (snapshot.status !== 'done' && snapshot.status !== 'failed' && snapshot.status !== 'cancelled')) {
    return null;
  }

  const ttl = ttlLabel(snapshot.expiresAt, now);
  const isDone = snapshot.status === 'done';
  const artifactExpired = isDone && snapshot.artifactExpired === true;
  // 兼容旧版后端/旧历史记录：仅凭 expiresAt 判断产物已过期。
  const artifactGone = artifactExpired || (isDone && ttl.expired);

  return (
    <section
      aria-labelledby="pgs-result-heading"
      className="rounded-xl border border-line bg-panel p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="pgs-result-heading" className="text-[0.9375rem] font-semibold text-fg">
          渲染结果
        </h2>
        <span
          className={
            isDone
              ? 'rounded-full border border-ok/50 bg-ok-dim/70 px-2.5 py-0.5 text-[0.72rem] font-semibold text-ok-soft'
              : snapshot.status === 'failed'
                ? 'rounded-full border border-danger/50 bg-danger-dim/60 px-2.5 py-0.5 text-[0.72rem] font-semibold text-danger-strong'
                : 'rounded-full border border-line bg-elevated px-2.5 py-0.5 text-[0.72rem] font-semibold text-fg-dim'
          }
        >
          {isDone ? '✓ 已完成' : snapshot.status === 'failed' ? '✕ 失败' : '已取消'}
        </span>
      </div>

      {!isDone ? (
        <div className="mt-2 space-y-2">
          <p className="text-[0.75rem] leading-relaxed text-fg-dim">
            {snapshot.status === 'failed'
              ? formatFailureMessage(snapshot.error)
              : '任务已取消，未生成可下载的 .sup 文件。'}
          </p>
          {snapshot.status === 'failed' && (snapshot.errorCode || snapshot.errorDetail) && (
            <details className="rounded-md border border-line-soft bg-bg/50 px-2.5 py-1.5">
              <summary className="cursor-pointer text-[0.7rem] text-fg-faint">错误详情</summary>
              <div className="mt-1 space-y-1 text-[0.7rem] leading-relaxed text-fg-dim">
                {snapshot.errorCode && (
                  <p className="font-mono">错误码：{snapshot.errorCode}</p>
                )}
                {snapshot.errorDetail && (
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-bg/70 p-1.5 font-mono text-[0.65rem]">
                    {snapshot.errorDetail}
                  </pre>
                )}
              </div>
            </details>
          )}
          <button
            type="button"
            onClick={onRerender}
            className="rounded-md border border-accent/55 bg-accent-dim/50 px-3 py-1.5 text-[0.75rem] font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-dim"
          >
            使用当前参数重新渲染
          </button>
        </div>
      ) : (
        <>
          <dl className="mt-2 grid gap-x-4 gap-y-1.5 text-[0.75rem] leading-relaxed sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">输出文件</dt>
              <dd className="min-w-0 truncate font-mono text-fg-dim">{snapshot.outputFileName}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">大小</dt>
              <dd className="font-mono text-fg-dim">{formatBytes(snapshot.outputSizeBytes)}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">耗时</dt>
              <dd className="font-mono text-fg-dim">{formatElapsed(snapshot.elapsedMs)}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">画幅 / 帧率</dt>
              <dd className="font-mono text-fg-dim">
                {resolutionLabel(snapshot.resolution)} · {snapshot.fps} fps
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">引擎</dt>
              <dd className="font-mono text-fg-dim">{snapshot.engine}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-fg-faint">字体策略</dt>
              <dd className="min-w-0 truncate text-fg-dim">{fontPolicyLabel}</dd>
            </div>
          </dl>

          <p className="mt-2 rounded-md border border-line-soft bg-bg/50 px-2.5 py-1.5 text-[0.72rem] leading-relaxed text-fg-faint">
            已保留原 ASS 不变；.sup 为独立图形字幕，不影响第 3 步导出。
          </p>

          {artifactGone && (
            <p className="mt-2 rounded-md border border-line bg-elevated/60 px-2.5 py-1.5 text-[0.72rem] leading-relaxed text-fg-dim">
              {artifactExpired
                ? formatArtifactExpiredMessage({
                    elapsedMs: snapshot.elapsedMs,
                    outputSizeBytes: snapshot.outputSizeBytes,
                  })
                : formatArtifactExpiredMessage({ withStats: false })}
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onDownload}
              disabled={downloading || artifactGone}
              className="rounded-md border border-accent/60 bg-accent-dim/55 px-3 py-1.5 text-[0.75rem] font-semibold text-accent transition-colors enabled:hover:border-accent enabled:hover:bg-accent-dim disabled:cursor-not-allowed disabled:opacity-45"
            >
              {downloading ? '下载中…' : '下载 .sup'}
            </button>
            {artifactGone ? (
              <>
                <span className="text-[0.72rem] text-fg-faint">产物已清理</span>
                <button
                  type="button"
                  onClick={onRerender}
                  className="rounded-md border border-accent/55 bg-accent-dim/50 px-3 py-1.5 text-[0.75rem] font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-dim"
                >
                  重新渲染
                </button>
              </>
            ) : (
              <span className="text-[0.72rem] text-fg-faint">
                {`保留至 ${formatDateTime(snapshot.expiresAt)}`} · {ttl.text}
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
