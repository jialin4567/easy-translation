'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CONFIG_IMPORTED_EVENT } from '@/lib/configExportImport';
import type { SubtitleCue } from './cleanEngine';
import { loadReplaceRuleGroups, saveReplaceRuleGroups, type ReplaceRuleGroup } from './replaceEngine';
import { ReplaceBatchTab, type ReplaceBatchHandle, type ReplaceSelectionSummary } from './replace/ReplaceBatchTab';
import { ReplaceSingleTab } from './replace/ReplaceSingleTab';

interface ReplaceModalProps {
  open: boolean;
  fileName: string;
  /** currentResult.replaceInputCues：含拆分与子段手改，不含 1C 歌词重排 */
  cues: readonly SubtitleCue[];
  onClose: () => void;
  /** cueId -> 新文本，统一写入手动修改覆盖层 */
  onApply: (edits: Record<string, string>, actionLabel?: string) => void;
}

type ReplaceTab = 'single' | 'batch';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function ReplaceModal({ open, fileName, cues, onClose, onApply }: ReplaceModalProps) {
  const [tab, setTab] = useState<ReplaceTab>('single');
  const [groups, setGroups] = useState<ReplaceRuleGroup[]>(() => loadReplaceRuleGroups());
  const [batchSelection, setBatchSelection] = useState<ReplaceSelectionSummary>({
    count: 0,
    hits: 0,
  });

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const innerLayerOpenRef = useRef(false);
  const batchRef = useRef<ReplaceBatchHandle | null>(null);
  const groupsDirtyRef = useRef(false);

  const changeGroups = useCallback(
    (updater: (prev: ReplaceRuleGroup[]) => ReplaceRuleGroup[]) => {
      groupsDirtyRef.current = true;
      setGroups(updater);
    },
    [],
  );

  // 仅在用户实际编辑分组后持久化，避免打开弹窗时覆盖刚导入的配置
  useEffect(() => {
    if (!groupsDirtyRef.current) return;
    saveReplaceRuleGroups(groups);
  }, [groups]);

  // 配置导入后热刷新分组（含旧版平铺规则迁移）
  useEffect(() => {
    if (!open) return;
    const handler = () => {
      groupsDirtyRef.current = false;
      setGroups(loadReplaceRuleGroups());
      setBatchSelection({ count: 0, hits: 0 });
    };
    window.addEventListener(CONFIG_IMPORTED_EVENT, handler);
    return () => window.removeEventListener(CONFIG_IMPORTED_EVENT, handler);
  }, [open]);

  // 打开时聚焦首个输入框；关闭时焦点归还触发按钮
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const timer = window.setTimeout(() => {
      dialogRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      restoreFocusRef.current?.focus?.();
    };
  }, [open]);

  // 全局 Esc：内层（行内编辑 / 新建 / 重命名）打开时让位
  useEffect(() => {
    if (!open) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (innerLayerOpenRef.current) return;
      onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  const handleInnerLayerChange = useCallback((openLayer: boolean) => {
    innerLayerOpenRef.current = openLayer;
  }, []);

  const handleSelectionChange = useCallback((summary: ReplaceSelectionSummary) => {
    setBatchSelection((prev) =>
      prev.count === summary.count && prev.hits === summary.hits ? prev : summary,
    );
  }, []);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const nodes = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [],
    ).filter((node) => node.offsetParent !== null || node === document.activeElement);
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !nodes.includes(active as HTMLElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !nodes.includes(active as HTMLElement))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] p-3 sm:p-5 compact:p-0">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="replace-modal-title"
        onKeyDown={handleDialogKeyDown}
        className="flex h-[min(92vh,54rem)] w-[min(100%,80rem)] flex-col overflow-hidden rounded-xl border border-line bg-panel text-fg shadow-[var(--shadow-modal)] compact:h-[100dvh] compact:w-full compact:rounded-none compact:border-0"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-elevated px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-dim font-mono text-[0.8125rem] font-bold text-accent">
              ⇄
            </span>
            <h2
              id="replace-modal-title"
              className="truncate text-[1rem] font-semibold text-fg"
            >
              查找与替换 - {fileName}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭查找替换弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[1.125rem] text-fg-dim hover:border-line hover:bg-panel hover:text-fg"
          >
            ×
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1 border-b border-line bg-panel px-4 py-2">
          <div role="tablist" aria-label="替换模式" className="flex rounded-lg border border-line bg-panel p-1">
            <button
              type="button"
              role="tab"
              id="replace-tab-single"
              aria-selected={tab === 'single'}
              aria-controls="replace-panel-single"
              onClick={() => setTab('single')}
              className={[
                'h-7 rounded-md px-3 text-[0.8125rem] font-medium transition-colors',
                tab === 'single'
                  ? 'bg-elevated-2 font-semibold text-accent'
                  : 'text-fg-dim hover:text-fg',
              ].join(' ')}
            >
              查找与替换
            </button>
            <button
              type="button"
              role="tab"
              id="replace-tab-batch"
              aria-selected={tab === 'batch'}
              aria-controls="replace-panel-batch"
              onClick={() => setTab('batch')}
              className={[
                'h-7 rounded-md px-3 text-[0.8125rem] font-medium transition-colors',
                tab === 'batch'
                  ? 'bg-elevated-2 font-semibold text-accent'
                  : 'text-fg-dim hover:text-fg',
              ].join(' ')}
            >
              批量替换
            </button>
          </div>
          <span className="ml-auto hidden text-[0.72rem] text-fg-faint sm:inline">
            {tab === 'single' ? 'Esc 关闭弹窗 · F3 导航命中' : 'Esc 关闭弹窗'}
          </span>
        </div>

        {tab === 'single' ? (
          <div
            role="tabpanel"
            id="replace-panel-single"
            aria-labelledby="replace-tab-single"
            className="flex min-h-0 flex-1 flex-col"
          >
            <ReplaceSingleTab cues={cues} onApply={onApply} />
          </div>
        ) : (
          <div
            role="tabpanel"
            id="replace-panel-batch"
            aria-labelledby="replace-tab-batch"
            className="flex min-h-0 flex-1 flex-col"
          >
            <ReplaceBatchTab
              ref={batchRef}
              cues={cues}
              groups={groups}
              onChangeGroups={changeGroups}
              onApply={onApply}
              onSelectionChange={handleSelectionChange}
              onInnerLayerChange={handleInnerLayerChange}
            />
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-elevated px-4 py-2.5">
          <div className="text-[0.72rem] text-fg-dim">
            将写入「手动修改」覆盖层，可随时清空；AI 审阅与歌词后置互不影响
          </div>
          <div className="flex items-center gap-2">
            {tab === 'batch' && (
              <button
                type="button"
                disabled={batchSelection.count === 0}
                onClick={() => batchRef.current?.applySelected()}
                className="h-8 rounded-lg bg-accent px-4 text-[0.875rem] font-semibold text-accent-ink transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                应用替换（已选 {batchSelection.count} 条 / {batchSelection.hits} 处）
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-lg border border-line bg-panel px-4 text-[0.875rem] text-fg-dim transition-colors hover:text-fg"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
