'use client';

interface RenderActionBarProps {
  fileLabel: string;
  paramsLabel: string;
  fontPolicyLabel: string;
  disabledReason: string | null;
  submitting: boolean;
  onRender: () => void;
}

export function RenderActionBar({
  fileLabel,
  paramsLabel,
  fontPolicyLabel,
  disabledReason,
  submitting,
  onRender,
}: RenderActionBarProps) {
  const disabled = disabledReason !== null || submitting;

  return (
    <div className="sticky bottom-0 z-20 mt-3 rounded-xl border border-line bg-elevated/95 px-4 py-3 shadow-[var(--shadow-modal)] backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[0.8125rem] font-semibold text-fg">{fileLabel}</div>
          <div className="mt-0.5 truncate text-[0.72rem] text-fg-dim">
            {paramsLabel} · {fontPolicyLabel}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <button
            type="button"
            onClick={onRender}
            disabled={disabled}
            aria-describedby={disabledReason ? 'pgs-render-disabled-reason' : undefined}
            className="rounded-lg border border-accent/70 bg-accent px-5 py-2 text-[0.875rem] font-bold text-accent-ink transition-colors enabled:hover:bg-accent-hover disabled:cursor-not-allowed disabled:border-line disabled:bg-elevated-2 disabled:text-fg-faint disabled:opacity-70"
          >
            {submitting ? '提交中…' : '开始渲染'}
          </button>
          {disabledReason && (
            <span
              id="pgs-render-disabled-reason"
              className="max-w-[18rem] text-right text-[0.68rem] leading-snug text-fg-faint"
            >
              {disabledReason}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
