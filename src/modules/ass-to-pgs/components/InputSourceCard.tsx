'use client';

import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AssMeta } from '../lib/assMeta';
import { formatBytes, formatDurationLabel } from '../lib/format';
import type { AssWorkspaceFile } from '../hooks/useRelayAssFiles';

interface InputSourceCardProps {
  files: AssWorkspaceFile[];
  selectedId: string | null;
  maxBytes: number | null;
  onSelect: (id: string) => void;
  onUpload: (files: FileList | File[]) => Promise<void>;
  onRemove: (id: string) => void;
}

function MetaRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="shrink-0 text-fg-faint">{label}</dt>
      <dd className="min-w-0 text-right text-fg-dim">{value}</dd>
    </div>
  );
}

export function AssSummary({ meta, maxBytes }: { meta: AssMeta; maxBytes: number | null }) {
  const tooLarge = maxBytes !== null && meta.byteLength > maxBytes;
  const styleChips = meta.styles.slice(0, 6);
  const hiddenStyles = meta.styles.length - styleChips.length;

  return (
    <div className="mt-3 rounded-lg border border-line-soft bg-bg/60 px-3 py-2.5">
      {(!meta.ok || tooLarge) && (
        <div
          role="alert"
          className="mb-2 rounded-md border border-danger/45 bg-danger-dim/50 px-2.5 py-1.5 text-[0.72rem] leading-relaxed text-danger-strong"
        >
          {!meta.ok && meta.error}
          {!meta.ok && tooLarge ? '；' : ''}
          {tooLarge && maxBytes
            ? `文件 ${formatBytes(meta.byteLength)} 超过服务端上限 ${formatBytes(maxBytes)}`
            : ''}
        </div>
      )}

      <dl className="space-y-1 text-[0.75rem] leading-relaxed">
        <MetaRow
          label="PlayRes"
          value={
            meta.playResX && meta.playResY ? `${meta.playResX} × ${meta.playResY}` : '未声明'
          }
        />
        <MetaRow label="样式 / 对白" value={`${meta.styleCount} 个样式 · ${meta.dialogueCount} 条对白`} />
        <MetaRow label="总时长" value={formatDurationLabel(meta.totalDurationMs)} />
        <MetaRow label="体积" value={formatBytes(meta.byteLength)} />
        <MetaRow
          label="编码"
          value={`BOM ${meta.hasBom ? '✓' : '—'} · ${meta.lineEnding.toUpperCase()}`}
        />
      </dl>

      {meta.styles.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {styleChips.map((style) => (
            <span
              key={style.name}
              title={`${style.name} · ${style.fontName || '未指定字体'}`}
              className={[
                'max-w-full truncate rounded border px-1.5 py-0.5 text-[0.68rem]',
                style.isVertical
                  ? 'border-info/45 bg-info-dim/60 text-info-soft'
                  : 'border-line bg-elevated text-fg-dim',
              ].join(' ')}
            >
              {style.isVertical ? '@' : ''}
              {style.name}
            </span>
          ))}
          {hiddenStyles > 0 && (
            <span className="rounded border border-line-soft px-1.5 py-0.5 text-[0.68rem] text-fg-faint">
              +{hiddenStyles}
            </span>
          )}
        </div>
      )}

      {meta.previewLines.length > 0 && (
        <details className="mt-2 rounded-md border border-line-soft bg-panel/50 px-2 py-1.5">
          <summary className="cursor-pointer text-[0.72rem] font-medium text-fg-dim">
            对白预览（前 {Math.min(5, meta.previewLines.length)} 条）
          </summary>
          <ol className="mt-1.5 space-y-1 text-[0.72rem] leading-relaxed text-fg-dim">
            {meta.previewLines.slice(0, 5).map((line, index) => (
              <li key={index} className="line-clamp-2 break-words">
                {line}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

export function InputSourceCard({
  files,
  selectedId,
  maxBytes,
  onSelect,
  onUpload,
  onRemove,
}: InputSourceCardProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const selected = files.find((file) => file.id === selectedId) ?? files[0] ?? null;

  return (
    <section
      aria-labelledby="pgs-input-heading"
      className="rounded-xl border border-line bg-panel p-4"
      onDragEnter={(event) => {
        if (!Array.from(event.dataTransfer.types).includes('Files')) return;
        event.preventDefault();
        setDragActive(true);
      }}
      onDragOver={(event) => {
        if (!Array.from(event.dataTransfer.types).includes('Files')) return;
        event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragActive(false);
        if (event.dataTransfer.files?.length) void onUpload(event.dataTransfer.files);
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="pgs-input-heading" className="text-[0.9375rem] font-semibold text-fg">
          输入 ASS
          <span className="ml-2 text-[0.72rem] font-normal text-fg-faint">
            v1 一次渲染一个
          </span>
        </h2>
        {selected && (
          <span className="flex shrink-0 items-center gap-2">
            <span
              className={[
                'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[0.68rem] font-medium',
                selected.source === 'relay'
                  ? 'border-info/45 bg-info-dim/60 text-info-soft'
                  : 'border-line bg-elevated text-fg-dim',
              ].join(' ')}
            >
              <span aria-hidden="true">{selected.source === 'relay' ? '↳' : '↑'}</span>
              {selected.source === 'relay' ? '来自 ③ 接力' : '本地上传'}
            </span>
            <span className="text-[0.72rem] text-fg-faint">
              {formatBytes(selected.meta.byteLength)}
            </span>
          </span>
        )}
      </div>

      <div
        className={[
          'mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-3 py-2.5 transition-colors',
          dragActive
            ? 'border-accent bg-accent-dim/40'
            : 'border-line-strong bg-bg/50',
        ].join(' ')}
      >
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="rounded-md border border-accent/55 bg-accent-dim/50 px-3 py-1.5 text-[0.75rem] font-semibold text-accent transition-colors hover:border-accent hover:bg-accent-dim"
        >
          选择 .ass 文件
        </button>
        <span className="text-[0.72rem] text-fg-faint">
          或拖拽到此处 · 支持多选，仅渲染当前选中项
        </span>
        <input
          ref={inputRef}
          type="file"
          accept=".ass,text/plain"
          multiple
          className="hidden"
          onChange={(event) => {
            if (event.target.files?.length) void onUpload(event.target.files);
            event.target.value = '';
          }}
        />
      </div>

      {files.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="已载入的 ASS 文件">
          {files.map((file) => {
            const active = file.id === selected?.id;
            return (
              <li key={file.id} className="flex max-w-full items-center">
                <button
                  type="button"
                  aria-pressed={active}
                  title={file.fileName}
                  onClick={() => onSelect(file.id)}
                  className={[
                    'max-w-[16rem] truncate rounded-l-md border px-2 py-1 text-[0.72rem] transition-colors',
                    active
                      ? 'border-accent/70 bg-accent-dim/70 font-semibold text-accent'
                      : 'border-line bg-elevated text-fg-dim hover:text-fg',
                  ].join(' ')}
                >
                  {file.source === 'relay' ? '↳ ' : ''}
                  {file.fileName}
                  {!file.meta.ok ? ' ⚠' : ''}
                </button>
                <button
                  type="button"
                  onClick={() => onRemove(file.id)}
                  aria-label={`移除 ${file.fileName}`}
                  className="rounded-r-md border border-l-0 border-line bg-elevated px-1.5 py-1 text-[0.72rem] text-fg-faint transition-colors hover:text-danger-strong"
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {selected ? (
        <AssSummary meta={selected.meta} maxBytes={maxBytes} />
      ) : (
        <p className="mt-3 rounded-lg border border-dashed border-line-soft px-3 py-4 text-center text-[0.75rem] leading-relaxed text-fg-faint">
          尚未载入 ASS。请从第 3 步「送入第 4 步」，或直接在此上传 .ass。
        </p>
      )}
    </section>
  );
}
