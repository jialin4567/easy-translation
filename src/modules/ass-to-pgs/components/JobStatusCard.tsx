'use client';

import type { PgsJobPhase } from '../lib/jobReducer';
import { JOB_STATUS_LABELS, isActiveJobStatus, jobStatusLabel } from '../lib/jobReducer';
import type { PgsJobSnapshot } from '../lib/api';
import { formatElapsed, formatFailureMessage, toEpochMs } from '../lib/format';

interface JobStatusCardProps {
  phase: PgsJobPhase;
  snapshot: PgsJobSnapshot | null;
  error: string | null;
  now: number;
  timeoutMs: number;
  cancelConfirmOpen: boolean;
  cancelPending: boolean;
  onOpenCancel: () => void;
  onDismissCancel: () => void;
  onConfirmCancel: () => void;
}

function elapsedOf(snapshot: PgsJobSnapshot | null, now: number): number {
  if (!snapshot) return 0;
  const start = toEpochMs(snapshot.startedAt);
  if (start !== null) {
    const finished = toEpochMs(snapshot.finishedAt);
    const end = finished ?? now;
    if (end >= start) return Math.max(0, end - start);
  }
  return Math.max(0, snapshot.elapsedMs);
}

type NodeState = 'pending' | 'active' | 'done' | 'failed';

function nodeStates(phase: PgsJobPhase, hasStarted: boolean): NodeState[] {
  switch (phase) {
    case 'queued':
      return ['active', 'pending', 'pending'];
    case 'rendering':
      return ['done', 'active', 'pending'];
    case 'done':
      return ['done', 'done', 'done'];
    case 'failed':
      return ['done', hasStarted ? 'failed' : 'pending', 'pending'];
    case 'cancelled':
      return ['done', 'failed', 'failed'];
    default:
      return ['pending', 'pending', 'pending'];
  }
}

const NODE_LABELS = ['排队', '渲染', '完成'];

function NodeDot({ state, index }: { state: NodeState; index: number }) {
  const className =
    state === 'done'
      ? 'border-ok/70 bg-ok/15 text-ok-soft'
      : state === 'active'
        ? 'border-accent/80 bg-accent-dim text-accent'
        : state === 'failed'
          ? 'border-danger/70 bg-danger-dim text-danger-strong'
          : 'border-line-strong text-fg-faint';
  return (
    <span
      className={`flex h-6 w-6 items-center justify-center rounded-full border font-mono text-[0.7rem] font-bold ${className}`}
    >
      {state === 'done' ? '✓' : state === 'failed' ? '✕' : index + 1}
    </span>
  );
}

export function JobStatusCard({
  phase,
  snapshot,
  error,
  now,
  timeoutMs,
  cancelConfirmOpen,
  cancelPending,
  onOpenCancel,
  onDismissCancel,
  onConfirmCancel,
}: JobStatusCardProps) {
  const elapsed = elapsedOf(snapshot, now);
  const active = isActiveJobStatus(phase);
  const states = nodeStates(phase, Boolean(snapshot?.startedAt));

  return (
    <section
      aria-labelledby="pgs-job-heading"
      className="rounded-xl border border-line bg-panel p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="pgs-job-heading" className="text-[0.9375rem] font-semibold text-fg">
          渲染进度
        </h2>
        <span
          className={[
            'rounded-full border px-2.5 py-0.5 text-[0.72rem] font-semibold',
            phase === 'done'
              ? 'border-ok/50 bg-ok-dim/70 text-ok-soft'
              : phase === 'failed'
                ? 'border-danger/50 bg-danger-dim/60 text-danger-strong'
                : phase === 'cancelled' || phase === 'expired'
                  ? 'border-line bg-elevated text-fg-dim'
                  : phase === 'idle'
                    ? 'border-line bg-elevated text-fg-faint'
                    : 'border-accent/50 bg-accent-dim/60 text-accent',
          ].join(' ')}
        >
          {snapshot ? JOB_STATUS_LABELS[snapshot.status] : jobStatusLabel(phase)}
        </span>
      </div>

      {phase === 'idle' && !snapshot ? (
        <p className="mt-2 text-[0.75rem] leading-relaxed text-fg-faint">
          尚未提交渲染任务。配置参数后点击右下角「开始渲染」。
        </p>
      ) : phase === 'expired' && !snapshot ? (
        <div className="mt-2 rounded-md border border-line bg-elevated/60 px-2.5 py-1.5">
          <p className="text-[0.75rem] leading-relaxed text-fg-dim">{error}</p>
          <p className="mt-1 text-[0.7rem] leading-relaxed text-fg-faint">
            这不代表渲染失败；若任务曾成功完成，可在下方「最近任务」查看记录或直接重新提交。
          </p>
        </div>
      ) : (
        <>
          <ol className="mt-3 flex items-center gap-2" aria-label="渲染阶段">
            {NODE_LABELS.map((label, index) => (
              <li key={label} className="flex min-w-0 flex-1 items-center gap-2">
                <NodeDot state={states[index]} index={index} />
                <span
                  className={[
                    'truncate text-[0.72rem]',
                    states[index] === 'active'
                      ? 'font-semibold text-accent'
                      : states[index] === 'done'
                        ? 'text-ok-soft'
                        : states[index] === 'failed'
                          ? 'text-danger-strong'
                          : 'text-fg-faint',
                  ].join(' ')}
                >
                  {label}
                </span>
                {index < NODE_LABELS.length - 1 && (
                  <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-line" />
                )}
              </li>
            ))}
          </ol>

          {active && (
            <div className="mt-3">
              <div
                role="progressbar"
                aria-label="渲染进度"
                aria-valuetext={
                  phase === 'queued'
                    ? `排队中，第 ${snapshot?.queuePosition ?? 0} 位`
                    : `渲染中，已耗时 ${formatElapsed(elapsed)}`
                }
                className="h-1.5 overflow-hidden rounded-full bg-elevated"
              >
                <div className="h-full w-1/3 rounded-full bg-accent motion-safe:animate-pulse" />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[0.72rem] text-fg-dim">
                <span>
                  {phase === 'queued' && snapshot
                    ? `当前排队位次：第 ${snapshot.queuePosition} 位`
                    : '正在逐帧烧录位图字幕…'}
                </span>
                <span className="font-mono text-fg-faint">
                  <span role="timer" aria-live="off">
                    {formatElapsed(elapsed)}
                  </span>
                  {' / '}
                  超时上限 {formatElapsed(timeoutMs)}
                </span>
              </div>
            </div>
          )}

          {(snapshot?.status === 'failed' || phase === 'failed') && (snapshot?.error || error) && (
            <div className="mt-2 rounded-md border border-danger/40 bg-danger-dim/40 px-2.5 py-1.5">
              <p className="text-[0.72rem] leading-relaxed text-danger-strong">
                {formatFailureMessage(snapshot?.error || error)}
              </p>
              {(snapshot?.errorCode || snapshot?.errorDetail) && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-[0.68rem] text-fg-faint">
                    错误详情
                  </summary>
                  <div className="mt-1 space-y-1 text-[0.68rem] leading-relaxed text-fg-dim">
                    {snapshot?.errorCode && (
                      <p className="font-mono">错误码：{snapshot.errorCode}</p>
                    )}
                    {snapshot?.errorDetail && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-bg/60 p-1.5 font-mono text-[0.65rem]">
                        {snapshot.errorDetail}
                      </pre>
                    )}
                  </div>
                </details>
              )}
            </div>
          )}

          {active && (
            <div className="mt-3">
              {cancelConfirmOpen ? (
                <div className="rounded-md border border-danger/40 bg-danger-dim/35 px-2.5 py-2">
                  <p className="text-[0.72rem] leading-relaxed text-fg">
                    确认取消？已生成的帧将被丢弃，且无法恢复。
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      autoFocus
                      onClick={onDismissCancel}
                      className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors hover:border-line-strong hover:text-fg"
                    >
                      继续渲染
                    </button>
                    <button
                      type="button"
                      onClick={onConfirmCancel}
                      disabled={cancelPending}
                      className="rounded-md border border-danger/55 bg-danger-dim/60 px-2.5 py-1 text-[0.72rem] font-semibold text-danger-strong transition-colors enabled:hover:bg-danger-dim disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {cancelPending ? '取消中…' : '确认取消'}
                    </button>
                    <span className="text-[0.68rem] text-fg-faint">5 秒后自动继续渲染</span>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={onOpenCancel}
                  className="rounded-md border border-line bg-transparent px-2.5 py-1 text-[0.72rem] font-semibold text-fg-dim transition-colors hover:border-danger/50 hover:text-danger-strong"
                >
                  取消渲染
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
