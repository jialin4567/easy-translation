'use client';

import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ReplaceMode, ReplaceRule } from '../replaceEngine';

export interface ReplaceRuleRow {
  rule: ReplaceRule;
  groupId: string;
  groupName: string;
  indexInGroup: number;
  totalInGroup: number;
}

export interface ReplaceRuleFilterState {
  keyword: string;
  mode: ReplaceMode | 'all';
  status: 'all' | 'enabled' | 'disabled';
}

interface ReplaceRuleTableProps {
  rows: readonly ReplaceRuleRow[];
  totalCount: number;
  filter: ReplaceRuleFilterState;
  onFilterChange: (patch: Partial<ReplaceRuleFilterState>) => void;
  filtered: boolean;
  errors: Record<string, string>;
  showGroup: boolean;
  onUpdate: (groupId: string, ruleId: string, patch: Partial<Omit<ReplaceRule, 'id'>>) => void;
  onMove: (groupId: string, ruleId: string, delta: -1 | 1) => void;
  onDelete: (groupId: string, ruleId: string) => void;
  onAdd: () => void;
  canAdd?: boolean;
  onInnerLayerChange: (open: boolean) => void;
}

function isCaseSensitive(rule: ReplaceRule): boolean {
  return rule.caseSensitive ?? rule.mode !== 'plain';
}

function patternLabel(rule: ReplaceRule): string {
  if (rule.mode === 'regex') return '.*';
  return isCaseSensitive(rule) ? 'Aa' : '普通';
}

function RuleEditor({
  rule,
  error,
  onChange,
  onDone,
}: {
  rule: ReplaceRule;
  error?: string;
  onChange: (patch: Partial<Omit<ReplaceRule, 'id'>>) => void;
  onDone: () => void;
}) {
  const caseSensitive = isCaseSensitive(rule);
  const useRegex = rule.mode === 'regex';

  return (
    <div className="space-y-2 rounded-lg border border-line bg-panel p-2.5">
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          autoFocus
          type="text"
          value={rule.find}
          onChange={(event) => onChange({ find: event.target.value })}
          aria-label="查找内容"
          placeholder="查找"
          className={[
            'h-7 w-full rounded border bg-elevated px-2 font-mono text-[0.75rem] text-fg',
            error ? 'border-danger' : 'border-line focus:border-accent',
          ].join(' ')}
        />
        <input
          type="text"
          value={rule.replace}
          onChange={(event) => onChange({ replace: event.target.value })}
          aria-label="替换为"
          placeholder="替换为"
          className="h-7 w-full rounded border border-line bg-elevated px-2 font-mono text-[0.75rem] text-fg focus:border-accent"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-pressed={caseSensitive}
          onClick={() => onChange({ caseSensitive: !caseSensitive })}
          className={[
            'h-7 rounded-full border px-2.5 text-[0.7rem]',
            caseSensitive
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim',
          ].join(' ')}
        >
          区分大小写
        </button>
        <button
          type="button"
          aria-pressed={Boolean(rule.wholeWord)}
          onClick={() => onChange({ wholeWord: !rule.wholeWord })}
          title="按词边界匹配：英文不命中单词内部，CJK 不命中更长词组内部；以标点开头或结尾的查找词不受影响"
          className={[
            'h-7 rounded-full border px-2.5 text-[0.7rem]',
            rule.wholeWord
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim',
          ].join(' ')}
        >
          全词匹配
        </button>
        <button
          type="button"
          aria-pressed={useRegex}
          onClick={() => onChange({ mode: useRegex ? 'plain' : 'regex', caseSensitive })}
          className={[
            'h-7 rounded-full border px-2.5 text-[0.7rem]',
            useRegex
              ? 'border-accent bg-accent-dim text-accent'
              : 'border-line bg-elevated text-fg-dim',
          ].join(' ')}
        >
          正则表达式
        </button>
        <input
          type="text"
          value={rule.description ?? rule.note}
          onChange={(event) => onChange({ description: event.target.value })}
          aria-label="规则描述"
          placeholder="描述（可选）"
          className="h-7 min-w-[8rem] flex-1 rounded border border-line bg-elevated px-2 text-[0.72rem] text-fg-dim focus:border-accent"
        />
        <button
          type="button"
          onClick={onDone}
          className="h-7 rounded-md border border-accent/45 bg-accent-dim/45 px-3 text-[0.72rem] text-accent hover:bg-accent-dim/75"
        >
          完成
        </button>
      </div>
      {error && <p className="text-[0.7rem] text-danger-soft">正则表达式无效：{error}</p>}
    </div>
  );
}

export function ReplaceRuleTable({
  rows,
  totalCount,
  filter,
  onFilterChange,
  filtered,
  errors,
  showGroup,
  onUpdate,
  onMove,
  onDelete,
  onAdd,
  canAdd = true,
  onInnerLayerChange,
}: ReplaceRuleTableProps) {
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const innerOpen = Boolean(editingRuleId || confirmDeleteId);
  useEffect(() => {
    onInnerLayerChange(innerOpen);
    return () => onInnerLayerChange(false);
  }, [innerOpen, onInnerLayerChange]);

  useEffect(() => {
    return () => {
      if (deleteTimer.current) clearTimeout(deleteTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!innerOpen) return;
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setEditingRuleId(null);
      setConfirmDeleteId(null);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [innerOpen]);

  const requestDelete = (groupId: string, ruleId: string) => {
    if (confirmDeleteId === ruleId) {
      if (deleteTimer.current) clearTimeout(deleteTimer.current);
      setConfirmDeleteId(null);
      if (editingRuleId === ruleId) setEditingRuleId(null);
      onDelete(groupId, ruleId);
      return;
    }
    setConfirmDeleteId(ruleId);
    if (deleteTimer.current) clearTimeout(deleteTimer.current);
    deleteTimer.current = setTimeout(() => setConfirmDeleteId(null), 3000);
  };

  const handleTableKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    if (filtered) return;
    const target = event.target as HTMLElement;
    const row = target.closest('tr[data-rule-id]');
    const ruleId = row?.getAttribute('data-rule-id');
    const match = rows.find((item) => item.rule.id === ruleId);
    if (!match) return;
    event.preventDefault();
    onMove(match.groupId, match.rule.id, event.key === 'ArrowUp' ? -1 : 1);
  };

  const filterBar = (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-elevated px-2.5 py-2">
      <input
        type="search"
        value={filter.keyword}
        onChange={(event) => onFilterChange({ keyword: event.target.value })}
        placeholder="筛选关键词"
        aria-label="筛选规则关键词"
        className="h-7 min-w-[8rem] flex-1 rounded border border-line bg-panel px-2 text-[0.75rem] text-fg focus:border-accent"
      />
      <select
        value={filter.mode}
        onChange={(event) =>
          onFilterChange({ mode: event.target.value as ReplaceRuleFilterState['mode'] })
        }
        aria-label="按匹配模式筛选"
        className="h-7 rounded border border-line bg-panel px-1.5 text-[0.72rem] text-fg"
      >
        <option value="all">全部模式</option>
        <option value="plain">普通</option>
        <option value="caseSensitive">Aa</option>
        <option value="regex">.*</option>
      </select>
      <select
        value={filter.status}
        onChange={(event) =>
          onFilterChange({ status: event.target.value as ReplaceRuleFilterState['status'] })
        }
        aria-label="按启用状态筛选"
        className="h-7 rounded border border-line bg-panel px-1.5 text-[0.72rem] text-fg"
      >
        <option value="all">全部状态</option>
        <option value="enabled">启用</option>
        <option value="disabled">停用</option>
      </select>
      <span className="font-mono text-[0.7rem] text-fg-faint">
        显示 {rows.length}/{totalCount}
      </span>
      <button
        type="button"
        onClick={onAdd}
        disabled={!canAdd}
        title={canAdd ? '新增规则' : '已达规则数量上限'}
        className="ml-auto h-7 rounded-md border border-accent/45 bg-accent-dim/40 px-2.5 text-[0.72rem] text-accent hover:bg-accent-dim/70 disabled:opacity-40"
      >
        ＋新增规则
      </button>
    </div>
  );

  const renderActions = (row: ReplaceRuleRow) => {
    const { rule, groupId } = row;
    const confirming = confirmDeleteId === rule.id;
    const canMove = !filtered;
    return (
      <div className="flex items-center justify-end gap-0.5">
        <button
          type="button"
          onClick={() => onMove(groupId, rule.id, -1)}
          disabled={!canMove || row.indexInGroup === 0}
          aria-label={`上移规则：${rule.find}`}
          title={filtered ? '清除筛选后可调整顺序' : '上移（Alt+↑）'}
          className="h-7 w-7 rounded text-[0.75rem] text-fg-dim hover:bg-elevated-2 hover:text-fg disabled:opacity-30"
        >
          ↑
        </button>
        <button
          type="button"
          onClick={() => onMove(groupId, rule.id, 1)}
          disabled={!canMove || row.indexInGroup === row.totalInGroup - 1}
          aria-label={`下移规则：${rule.find}`}
          title={filtered ? '清除筛选后可调整顺序' : '下移（Alt+↓）'}
          className="h-7 w-7 rounded text-[0.75rem] text-fg-dim hover:bg-elevated-2 hover:text-fg disabled:opacity-30"
        >
          ↓
        </button>
        <button
          type="button"
          onClick={() => setEditingRuleId(editingRuleId === rule.id ? null : rule.id)}
          aria-label={`编辑规则：${rule.find}`}
          aria-expanded={editingRuleId === rule.id}
          className="h-7 w-7 rounded text-[0.75rem] text-fg-dim hover:bg-elevated-2 hover:text-fg"
        >
          ✎
        </button>
        <button
          type="button"
          onClick={() => requestDelete(groupId, rule.id)}
          aria-label={confirming ? `确认删除规则：${rule.find}` : `删除规则：${rule.find}`}
          title={confirming ? '再次点击确认删除' : '删除'}
          className={[
            'h-7 rounded px-1.5 text-[0.72rem]',
            confirming
              ? 'bg-danger/25 text-danger-strong'
              : 'text-fg-dim hover:bg-danger/20 hover:text-danger',
          ].join(' ')}
        >
          {confirming ? '确认' : '✕'}
        </button>
      </div>
    );
  };

  return (
    <>
      {/* ≥ lg：真表格 */}
      <div className="hidden min-h-0 flex-1 flex-col rounded-lg border border-line bg-panel lg:flex">
        {filterBar}
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-[0.78rem]">
            <thead className="sticky top-0 z-10 border-b border-line bg-elevated text-[0.72rem] text-fg-dim">
              <tr>
                <th scope="col" className="w-10 px-2 py-2 font-medium">
                  启用
                </th>
                <th scope="col" className="px-2 py-2 font-medium">
                  查找 → 替换
                </th>
                {showGroup && (
                  <th scope="col" className="w-28 px-2 py-2 font-medium">
                    分组
                  </th>
                )}
                <th scope="col" className="w-14 px-2 py-2 font-medium">
                  匹配
                </th>
                <th scope="col" className="w-12 px-2 py-2 font-medium" title="全词匹配">
                  全词
                </th>
                <th scope="col" className="px-2 py-2 font-medium">
                  描述
                </th>
                <th scope="col" className="w-28 px-2 py-2 text-right font-medium">
                  操作
                </th>
              </tr>
            </thead>
            <tbody
              onKeyDown={handleTableKeyDown}
              className="divide-y divide-line-soft"
            >
              {rows.map((row) => {
                const { rule, groupId } = row;
                const error = errors[rule.id];
                const editing = editingRuleId === rule.id;
                return (
                  <Fragment key={`${groupId}:${rule.id}`}>
                    <tr
                      data-rule-id={rule.id}
                      className={[
                        'align-middle',
                        error ? 'border-l-2 border-danger' : '',
                        editing ? 'bg-elevated/60' : 'hover:bg-elevated/45',
                      ].join(' ')}
                    >
                      <td className="px-2 py-2">
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          onChange={(event) =>
                            onUpdate(groupId, rule.id, { enabled: event.target.checked })
                          }
                          aria-label={`启用规则：${rule.find}`}
                          className="h-4 w-4 cursor-pointer"
                        />
                      </td>
                      <td className="min-w-0 px-2 py-2">
                        <div className="flex min-w-0 items-center gap-1 font-mono text-[0.74rem]">
                          <span
                            className="min-w-0 flex-1 truncate text-fg"
                            title={rule.find}
                          >
                            {rule.find || '（空）'}
                          </span>
                          <span className="shrink-0 text-fg-faint">→</span>
                          <span
                            className="min-w-0 flex-1 truncate text-fg-dim"
                            title={rule.replace}
                          >
                            {rule.replace || '（删除）'}
                          </span>
                        </div>
                        {error && (
                          <p className="mt-1 text-[0.68rem] text-danger-soft">
                            正则无效：{error}
                          </p>
                        )}
                      </td>
                      {showGroup && (
                        <td className="px-2 py-2">
                          <span
                            className="block truncate text-[0.72rem] text-fg-dim"
                            title={row.groupName}
                          >
                            {row.groupName}
                          </span>
                        </td>
                      )}
                      <td className="px-2 py-2">
                        <span
                          className={[
                            'rounded border px-1.5 py-0.5 font-mono text-[0.66rem]',
                            rule.mode === 'regex'
                              ? 'border-accent/40 bg-accent-dim text-accent'
                              : 'border-line bg-elevated text-fg-dim',
                          ].join(' ')}
                        >
                          {patternLabel(rule)}
                        </span>
                      </td>
                      <td className="px-2 py-2">
                        {rule.wholeWord ? (
                          <span
                            title="全词匹配"
                            className="rounded border border-info/40 bg-info-dim px-1.5 py-0.5 font-mono text-[0.66rem] text-info-soft"
                          >
                            ab
                          </span>
                        ) : (
                          <span className="text-[0.7rem] text-fg-faint">—</span>
                        )}
                      </td>
                      <td className="min-w-0 px-2 py-2">
                        <span
                          className="block truncate text-[0.72rem] text-fg-dim"
                          title={rule.description ?? rule.note}
                        >
                          {rule.description ?? rule.note ?? ''}
                        </span>
                      </td>
                      <td className="px-2 py-2">{renderActions(row)}</td>
                    </tr>
                    {editing && (
                      <tr>
                        <td colSpan={showGroup ? 7 : 6} className="bg-elevated/40 px-2 py-2">
                          <RuleEditor
                            rule={rule}
                            error={error}
                            onChange={(patch) => onUpdate(groupId, rule.id, patch)}
                            onDone={() => setEditingRuleId(null)}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td
                    colSpan={showGroup ? 7 : 6}
                    className="py-12 text-center text-[0.8125rem] text-fg-dim"
                  >
                    {totalCount === 0
                      ? '还没有替换规则，点击「＋新增规则」开始。'
                      : '当前筛选条件下没有规则。'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* < lg：卡片列表 */}
      <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-line bg-panel lg:hidden">
        {filterBar}
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
          {rows.map((row) => {
            const { rule, groupId } = row;
            const error = errors[rule.id];
            const editing = editingRuleId === rule.id;
            const confirming = confirmDeleteId === rule.id;
            return (
              <div
                key={`${groupId}:${rule.id}`}
                className={[
                  'rounded-lg border bg-elevated/50 p-2',
                  error ? 'border-danger/70' : 'border-line-soft',
                ].join(' ')}
              >
                <div className="flex min-w-0 items-start gap-2">
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    onChange={(event) =>
                      onUpdate(groupId, rule.id, { enabled: event.target.checked })
                    }
                    aria-label={`启用规则：${rule.find}`}
                    className="mt-1 h-4 w-4 shrink-0 cursor-pointer"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1 font-mono text-[0.74rem]">
                      <span className="min-w-0 flex-1 truncate text-fg" title={rule.find}>
                        {rule.find || '（空）'}
                      </span>
                      <span className="shrink-0 text-fg-faint">→</span>
                      <span className="min-w-0 flex-1 truncate text-fg-dim" title={rule.replace}>
                        {rule.replace || '（删除）'}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span className="rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[0.64rem] text-fg-dim">
                        {patternLabel(rule)}
                      </span>
                      {rule.wholeWord && (
                        <span className="rounded border border-info/40 bg-info-dim px-1.5 py-0.5 font-mono text-[0.64rem] text-info-soft">
                          ab
                        </span>
                      )}
                      {showGroup && (
                        <span className="truncate text-[0.66rem] text-fg-faint">
                          {row.groupName}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-[0.66rem] text-fg-faint">
                        {rule.description ?? rule.note ?? ''}
                      </span>
                    </div>
                    {error && (
                      <p className="mt-1 text-[0.68rem] text-danger-soft">正则无效：{error}</p>
                    )}
                  </div>
                  <div className="shrink-0">{renderActions(row)}</div>
                </div>
                {editing && (
                  <div className="mt-2">
                    <RuleEditor
                      rule={rule}
                      error={error}
                      onChange={(patch) => onUpdate(groupId, rule.id, patch)}
                      onDone={() => setEditingRuleId(null)}
                    />
                  </div>
                )}
                {confirming && (
                  <p className="mt-1 text-right text-[0.66rem] text-danger-soft">
                    再次点击「确认」删除该规则
                  </p>
                )}
              </div>
            );
          })}
          {rows.length === 0 && (
            <p className="py-10 text-center text-[0.8125rem] text-fg-dim">
              {totalCount === 0
                ? '还没有替换规则，点击「＋新增规则」开始。'
                : '当前筛选条件下没有规则。'}
            </p>
          )}
        </div>
      </div>
    </>
  );
}
