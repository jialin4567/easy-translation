'use client';

import type { PgsHistoryEntry } from '../lib/jobStorage';
import { formatBytes, formatDateTime, formatFailureMessage, toEpochMs } from '../lib/format';
import { JOB_STATUS_LABELS } from '../lib/jobReducer';

interface JobHistoryListProps {
  history: PgsHistoryEntry[];
  now: number;
  downloadingId: string | null;
  onDownload: (entry: PgsHistoryEntry) => void;
  onRetry: (entry: PgsHistoryEntry) => void;
  onRemove: (id: string) => void;
}

function isExpired(entry: PgsHistoryEntry, now: number): boolean {
  if (entry.status !== 'done') return false;
  const expires = toEpochMs(entry.expiresAt);
  return expires !== null && expires <= now;
}

export function JobHistoryList({
  history,
  now,
  downloadingId,
  onDownload,
  onRetry,
  onRemove,
}: JobHistoryListProps) {
  return (
    <section
      aria-labelledby="pgs-history-heading"
      className="rounded-xl border border-line bg-panel p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="pgs-history-heading" className="text-[0.9375rem] font-semibold text-fg">
          最近任务
        </h2>
        <span className="text-[0.72rem] text-fg-faint">本浏览器最多 5 条</span>
      </div>

      {history.length === 0 ? (
        <p className="mt-2 text-[0.75rem] leading-relaxed text-fg-faint">
          暂无历史任务。提交渲染后会在此保留最近 5 条记录。
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-line-soft">
          {history.map((entry) => {
            const expired = isExpired(entry, now) || entry.artifactExpired === true;
            const artifactExpired = entry.status === 'done' && expired;
            const canDownload = entry.status === 'done' && !artifactExpired;
            return (
              <li key={entry.id} className="flex flex-wrap items-center gap-2 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={
                        entry.status === 'done'
                          ? 'text-[0.72rem] font-semibold text-ok-soft'
                          : entry.status === 'failed'
                            ? 'text-[0.72rem] font-semibold text-danger-strong'
                            : 'text-[0.72rem] font-semibold text-fg-dim'
                      }
                    >
                      {JOB_STATUS_LABELS[entry.status]}
                    </span>
                    <span className="truncate text-[0.75rem] text-fg-dim">{entry.fileName}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[0.68rem] text-fg-faint">
                    {formatDateTime(entry.createdAt)} · {entry.engine} · {entry.resolution} ·{' '}
                    {entry.fps} fps · {formatBytes(entry.outputSizeBytes)}
                    {expired ? ' · 产物已清理' : ''}
                  </div>
                  {entry.status === 'failed' && (
                    <div
                      className="mt-0.5 break-all text-[0.68rem] leading-snug text-danger-strong"
                      title={entry.errorDetail || entry.error || undefined}
                    >
                      {formatFailureMessage(entry.error)}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {canDownload && (
                    <button
                      type="button"
                      onClick={() => onDownload(entry)}
                      disabled={downloadingId === entry.id}
                      className="rounded border border-line px-1.5 py-0.5 text-[0.68rem] text-fg-dim transition-colors enabled:hover:border-accent/60 enabled:hover:text-accent disabled:opacity-50"
                    >
                      {downloadingId === entry.id ? '下载中…' : '下载'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onRetry(entry)}
                    className="rounded border border-line px-1.5 py-0.5 text-[0.68rem] text-fg-dim transition-colors hover:border-accent/60 hover:text-accent"
                  >
                    重试
                  </button>
                  <button
                    type="button"
                    onClick={() => onRemove(entry.id)}
                    aria-label={`移除 ${entry.fileName} 的记录`}
                    className="rounded border border-line px-1.5 py-0.5 text-[0.68rem] text-fg-faint transition-colors hover:border-danger/50 hover:text-danger-strong"
                  >
                    移除
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
