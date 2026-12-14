'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ReplaceRuleGroup } from '../replaceEngine';

export interface ReplaceGroupSidebarProps {
  groups: readonly ReplaceRuleGroup[];
  /** 'all' 或具体分组 id */
  activeGroupId: string;
  onSelect: (id: string) => void;
  onToggleGroup: (id: string, enabled: boolean) => void;
  onCreate: (name: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onImportText: (text: string) => string;
  onExport: (groupIds?: readonly string[]) => void;
  totalRules: number;
  canCreate?: boolean;
  /** 侧栏内层状态（新建 / 重命名 / 删除确认）变化时通知外壳，用于 Esc 分层。 */
  onInnerLayerChange?: (open: boolean) => void;
}

function countEnabled(group: ReplaceRuleGroup): number {
  return group.rules.filter((rule) => rule.enabled).length;
}

function useGroupFileImport(onImportText: (text: string) => string) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [message, setMessage] = useState('');

  const handleImportFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setMessage(onImportText(text));
    } catch {
      setMessage('读取文件失败');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return { fileInputRef, message, handleImportFile };
}

function useInlineGroupActions(
  onCreate: (name: string) => void,
  onRename: (id: string, name: string) => void,
  onDelete: (id: string) => void,
) {
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (deleteTimer.current) clearTimeout(deleteTimer.current);
    },
    [],
  );

  const startRename = (group: ReplaceRuleGroup) => {
    setRenamingId(group.id);
    setRenameValue(group.name);
  };

  const commitRename = () => {
    if (!renamingId) return;
    const name = renameValue.trim();
    if (name) onRename(renamingId, name);
    setRenamingId(null);
  };

  const commitCreate = () => {
    const name = createName.trim();
    if (name) onCreate(name);
    setCreateName('');
    setCreating(false);
  };

  const cancelDelete = useCallback(() => {
    if (deleteTimer.current) clearTimeout(deleteTimer.current);
    setConfirmDeleteId(null);
  }, []);

  const requestDelete = (group: ReplaceRuleGroup) => {
    if (confirmDeleteId === group.id) {
      if (deleteTimer.current) clearTimeout(deleteTimer.current);
      setConfirmDeleteId(null);
      onDelete(group.id);
      return;
    }
    setConfirmDeleteId(group.id);
    if (deleteTimer.current) clearTimeout(deleteTimer.current);
    deleteTimer.current = setTimeout(() => setConfirmDeleteId(null), 3000);
  };

  return {
    creating,
    setCreating,
    createName,
    setCreateName,
    renamingId,
    setRenamingId,
    renameValue,
    setRenameValue,
    confirmDeleteId,
    startRename,
    commitRename,
    commitCreate,
    requestDelete,
    cancelDelete,
  };
}

type InlineActions = ReturnType<typeof useInlineGroupActions>;

function GroupRow({
  group,
  active,
  actions,
  onSelect,
  onToggleGroup,
}: {
  group: ReplaceRuleGroup;
  active: boolean;
  actions: InlineActions;
  onSelect: (id: string) => void;
  onToggleGroup: (id: string, enabled: boolean) => void;
}) {
  const enabled = countEnabled(group);
  const renaming = actions.renamingId === group.id;
  const confirming = actions.confirmDeleteId === group.id;

  return (
    <div
      className={[
        'group flex items-center gap-1 rounded-md border-l-2 pr-1 transition-colors',
        active ? 'border-accent bg-elevated-2' : 'border-transparent hover:bg-elevated',
      ].join(' ')}
    >
      <input
        type="checkbox"
        checked={group.enabled}
        onChange={(event) => onToggleGroup(group.id, event.target.checked)}
        aria-label={`整组启用：${group.name}，已启用 ${enabled}/${group.rules.length}`}
        title={`整组启用：${group.name}`}
        className="ml-1.5 h-3.5 w-3.5 shrink-0 cursor-pointer"
      />
      {renaming ? (
        <input
          autoFocus
          value={actions.renameValue}
          onChange={(event) => actions.setRenameValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') actions.commitRename();
            if (event.key === 'Escape') {
              // 让 Esc 只关闭内层重命名，不关闭弹窗
              event.stopPropagation();
              actions.setRenamingId(null);
            }
          }}
          onBlur={actions.commitRename}
          aria-label={`重命名分组 ${group.name}`}
          className="my-0.5 h-7 min-w-0 flex-1 rounded border border-accent bg-panel px-1.5 text-[0.75rem] text-fg"
        />
      ) : (
        <button
          type="button"
          data-group-id={group.id}
          onClick={() => onSelect(group.id)}
          onDoubleClick={() => actions.startRename(group)}
          onKeyDown={(event) => {
            if (event.key === 'F2') {
              event.preventDefault();
              actions.startRename(group);
            }
            if (event.key === 'Delete') {
              event.preventDefault();
              actions.requestDelete(group);
            }
          }}
          aria-pressed={active}
          title="双击或按 F2 重命名"
          className="flex min-w-0 flex-1 items-center gap-1 py-1.5 text-left text-[0.78rem]"
        >
          <span className="truncate text-fg-dim group-hover:text-fg">{group.name}</span>
          <span className="ml-auto shrink-0 font-mono text-[0.66rem] text-fg-faint">
            {enabled}/{group.rules.length}
          </span>
        </button>
      )}
      <button
        type="button"
        onClick={() => actions.requestDelete(group)}
        aria-label={
          confirming ? `确认删除分组 ${group.name}` : `删除分组 ${group.name}`
        }
        title={
          confirming
            ? `确认删除？组内 ${group.rules.length} 条规则将一并删除`
            : `删除分组（组内 ${group.rules.length} 条规则将一并删除）`
        }
        className={[
          'h-7 w-7 shrink-0 rounded text-[0.7rem] transition-colors',
          confirming
            ? 'bg-danger/25 text-danger-strong'
            : 'text-fg-faint opacity-0 hover:bg-danger/20 hover:text-danger focus:opacity-100 group-hover:opacity-100',
        ].join(' ')}
      >
        {confirming ? '确认' : '✕'}
      </button>
    </div>
  );
}

/** ≥ lg：左侧分组栏（含新建 / 重命名 / 删除 / 导入导出）。 */
export function ReplaceGroupSidebar({
  groups,
  activeGroupId,
  onSelect,
  onToggleGroup,
  onCreate,
  onRename,
  onDelete,
  onImportText,
  onExport,
  totalRules,
  canCreate = true,
  onInnerLayerChange,
}: ReplaceGroupSidebarProps) {
  const actions = useInlineGroupActions(onCreate, onRename, onDelete);
  const { fileInputRef, message, handleImportFile } = useGroupFileImport(onImportText);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { confirmDeleteId, cancelDelete } = actions;
  const innerOpen =
    actions.creating || Boolean(actions.renamingId) || Boolean(confirmDeleteId);
  useEffect(() => {
    onInnerLayerChange?.(innerOpen);
    return () => onInnerLayerChange?.(false);
  }, [innerOpen, onInnerLayerChange]);

  // 删除确认激活时，Esc 先取消确认，不关闭整个弹窗。
  useEffect(() => {
    if (!confirmDeleteId) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      cancelDelete();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [confirmDeleteId, cancelDelete]);

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
    ) {
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const ids = ['all', ...groups.map((group) => group.id)];
    const index = Math.max(0, ids.indexOf(activeGroupId));
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextId = ids[Math.min(ids.length - 1, Math.max(0, index + delta))];
    onSelect(nextId);
    const button = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-group-id="${CSS.escape(nextId)}"]`,
    );
    button?.focus();
  };

  return (
    <aside className="hidden min-h-0 w-[15rem] shrink-0 flex-col rounded-lg border border-line bg-panel lg:flex">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line bg-elevated px-2.5 py-2">
        <span className="text-[0.8125rem] font-semibold text-fg">规则组</span>
        <button
          type="button"
          onClick={() => actions.setCreating(true)}
          disabled={!canCreate}
          title={canCreate ? '新建分组' : '已达分组数量上限'}
          className="ml-auto h-7 rounded-md border border-accent/45 bg-accent-dim/40 px-2 text-[0.72rem] text-accent transition-colors hover:bg-accent-dim/70 disabled:opacity-40"
        >
          ＋新建
        </button>
      </div>

      {actions.creating && (
        <div className="shrink-0 border-b border-line px-2.5 py-2">
          <input
            autoFocus
            value={actions.createName}
            onChange={(event) => actions.setCreateName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') actions.commitCreate();
              if (event.key === 'Escape') {
                event.stopPropagation();
                actions.setCreating(false);
                actions.setCreateName('');
              }
            }}
            onBlur={actions.commitCreate}
            placeholder="分组名称"
            aria-label="新分组名称"
            className="h-7 w-full rounded border border-line bg-panel px-2 text-[0.75rem] text-fg focus:border-accent"
          />
        </div>
      )}

      <div
        ref={listRef}
        onKeyDown={handleListKeyDown}
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
      >
        <button
          type="button"
          data-group-id="all"
          onClick={() => onSelect('all')}
          aria-pressed={activeGroupId === 'all'}
          className={[
            'flex h-8 w-full items-center justify-between gap-2 rounded-md border-l-2 px-2 text-left text-[0.78rem] transition-colors',
            activeGroupId === 'all'
              ? 'border-accent bg-elevated-2 text-fg'
              : 'border-transparent text-fg-dim hover:bg-elevated hover:text-fg',
          ].join(' ')}
        >
          <span className="truncate">全部规则</span>
          <span className="shrink-0 font-mono text-[0.7rem] text-fg-faint">{totalRules}</span>
        </button>

        <div className="mt-1 space-y-0.5">
          {groups.map((group) => (
            <GroupRow
              key={group.id}
              group={group}
              active={activeGroupId === group.id}
              actions={actions}
              onSelect={onSelect}
              onToggleGroup={onToggleGroup}
            />
          ))}
        </div>
      </div>

      <div className="shrink-0 space-y-1.5 border-t border-line p-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-7 flex-1 rounded-md border border-line bg-panel px-2 text-[0.72rem] text-fg-dim transition-colors hover:text-fg"
          >
            导入
          </button>
          <button
            type="button"
            onClick={() => onExport()}
            className="h-7 flex-1 rounded-md border border-line bg-panel px-2 text-[0.72rem] text-fg-dim transition-colors hover:text-fg"
          >
            导出全部
          </button>
          {activeGroupId !== 'all' && (
            <button
              type="button"
              onClick={() => onExport([activeGroupId])}
              className="h-7 rounded-md border border-line bg-panel px-2 text-[0.72rem] text-fg-dim transition-colors hover:text-fg"
              title="仅导出当前分组"
            >
              当前
            </button>
          )}
        </div>
        <p className="text-[0.66rem] leading-snug text-fg-faint">
          执行顺序：分组自上而下，组内自上而下
        </p>
        {message && (
          <p role="status" className="text-[0.68rem] leading-snug text-ok-soft">
            {message}
          </p>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(event) => void handleImportFile(event.target.files?.[0])}
        />
      </div>
    </aside>
  );
}

/** < lg：顶部 select + ⋯ 菜单替代分组栏。 */
export function ReplaceGroupMobileBar({
  groups,
  activeGroupId,
  onSelect,
  onToggleGroup,
  onCreate,
  onRename,
  onDelete,
  onImportText,
  onExport,
  totalRules,
  canCreate = true,
}: ReplaceGroupSidebarProps) {
  const { fileInputRef, message, handleImportFile } = useGroupFileImport(onImportText);
  const active = groups.find((group) => group.id === activeGroupId) ?? null;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 lg:hidden">
      <select
        value={activeGroupId}
        onChange={(event) => onSelect(event.target.value)}
        aria-label="选择规则分组"
        className="h-8 min-w-[9rem] flex-1 rounded-md border border-line bg-panel px-2 text-[0.78rem] text-fg"
      >
        <option value="all">全部规则（{totalRules}）</option>
        {groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}（{countEnabled(group)}/{group.rules.length}）
          </option>
        ))}
      </select>
      {active && (
        <label className="flex h-8 items-center gap-1 rounded-md border border-line bg-panel px-2 text-[0.7rem] text-fg-dim">
          <input
            type="checkbox"
            checked={active.enabled}
            onChange={(event) => onToggleGroup(active.id, event.target.checked)}
            aria-label={`整组启用：${active.name}`}
            className="h-3.5 w-3.5 cursor-pointer"
          />
          启用
        </label>
      )}
      <details className="relative">
        <summary
          aria-label="分组操作"
          className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-md border border-line bg-panel text-fg-dim hover:text-fg"
        >
          ⋯
        </summary>
        <div className="absolute right-0 z-20 mt-1 w-44 space-y-1 rounded-lg border border-line bg-elevated p-2 shadow-[var(--shadow-modal)]">
          <button
            type="button"
            disabled={!canCreate}
            onClick={() => {
              const name = window.prompt('新分组名称');
              if (name?.trim()) onCreate(name.trim());
            }}
            className="h-7 w-full rounded px-2 text-left text-[0.75rem] text-fg-dim hover:bg-panel hover:text-fg disabled:opacity-40"
          >
            新建分组
          </button>
          {active && (
            <>
              <button
                type="button"
                onClick={() => {
                  const name = window.prompt('重命名分组', active.name);
                  if (name?.trim()) onRename(active.id, name.trim());
                }}
                className="h-7 w-full rounded px-2 text-left text-[0.75rem] text-fg-dim hover:bg-panel hover:text-fg"
              >
                重命名
              </button>
              <button
                type="button"
                onClick={() => {
                  if (
                    window.confirm(
                      `删除「${active.name}」？组内 ${active.rules.length} 条规则将一并删除。`,
                    )
                  ) {
                    onDelete(active.id);
                  }
                }}
                className="h-7 w-full rounded px-2 text-left text-[0.75rem] text-danger hover:bg-danger/15"
              >
                删除分组
              </button>
            </>
          )}
          <div className="my-1 border-t border-line" />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-7 w-full rounded px-2 text-left text-[0.75rem] text-fg-dim hover:bg-panel hover:text-fg"
          >
            导入 JSON
          </button>
          <button
            type="button"
            onClick={() => onExport(active ? [active.id] : undefined)}
            className="h-7 w-full rounded px-2 text-left text-[0.75rem] text-fg-dim hover:bg-panel hover:text-fg"
          >
            导出 JSON
          </button>
          {message && <p className="px-2 text-[0.68rem] text-ok-soft">{message}</p>}
        </div>
      </details>
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(event) => void handleImportFile(event.target.files?.[0])}
      />
      <p className="w-full text-[0.66rem] leading-snug text-fg-faint">
        执行顺序：分组自上而下，组内自上而下
      </p>
    </div>
  );
}
