'use client';

import {
  forwardRef,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { SubtitleCue } from '../cleanEngine';
import {
  buildReplaceEdits,
  compileRule,
  createEmptyReplaceRule,
  createEmptyReplaceRuleGroup,
  DEFAULT_REPLACE_GROUP_NAME,
  exportReplaceRuleGroupsJson,
  filterReplaceRules,
  importReplaceRuleGroupsJson,
  MAX_REPLACE_GROUPS,
  MAX_REPLACE_RULES,
  previewReplaceGroupsDetailed,
  type ReplaceRule,
  type ReplaceRuleGroup,
} from '../replaceEngine';
import { ReplaceDiffPreview } from './ReplaceDiffPreview';
import {
  ReplaceGroupMobileBar,
  ReplaceGroupSidebar,
} from './ReplaceGroupSidebar';
import {
  ReplaceRuleTable,
  type ReplaceRuleFilterState,
  type ReplaceRuleRow,
} from './ReplaceRuleTable';

export interface ReplaceSelectionSummary {
  count: number;
  hits: number;
}

export interface ReplaceBatchHandle {
  applySelected: () => void;
}

interface ReplaceBatchTabProps {
  cues: readonly SubtitleCue[];
  groups: readonly ReplaceRuleGroup[];
  onChangeGroups: (updater: (prev: ReplaceRuleGroup[]) => ReplaceRuleGroup[]) => void;
  onApply: (edits: Record<string, string>, actionLabel?: string) => void;
  onSelectionChange: (summary: ReplaceSelectionSummary) => void;
  onInnerLayerChange: (open: boolean) => void;
}

interface SelectionState {
  key: string;
  deselected: Set<string>;
}

const EMPTY_DESELECTED: ReadonlySet<string> = new Set<string>();
const EMPTY_FILTER: ReplaceRuleFilterState = { keyword: '', mode: 'all', status: 'all' };

function initialPreviewExpanded(): boolean {
  if (typeof window === 'undefined') return true;
  return window.innerHeight >= 700;
}

export const ReplaceBatchTab = forwardRef<ReplaceBatchHandle, ReplaceBatchTabProps>(
  function ReplaceBatchTab(
    { cues, groups, onChangeGroups, onApply, onSelectionChange, onInnerLayerChange },
    ref,
  ) {
    const [activeGroupId, setActiveGroupId] = useState('all');
    const [filter, setFilter] = useState<ReplaceRuleFilterState>(EMPTY_FILTER);
    const [selection, setSelection] = useState<SelectionState>({
      key: '',
      deselected: new Set(),
    });
    const [previewExpanded, setPreviewExpanded] = useState(initialPreviewExpanded);

    // 侧栏与规则表可能各自打开内层交互，合并后统一告知外壳 Esc 分层。
    const innerLayersRef = useRef({ sidebar: false, table: false });
    const notifyInnerLayer = useCallback(
      (layer: 'sidebar' | 'table', open: boolean) => {
        innerLayersRef.current[layer] = open;
        onInnerLayerChange(
          innerLayersRef.current.sidebar || innerLayersRef.current.table,
        );
      },
      [onInnerLayerChange],
    );
    const handleSidebarInnerLayer = useCallback(
      (open: boolean) => notifyInnerLayer('sidebar', open),
      [notifyInnerLayer],
    );
    const handleTableInnerLayer = useCallback(
      (open: boolean) => notifyInnerLayer('table', open),
      [notifyInnerLayer],
    );

    const deferredGroups = useDeferredValue(groups);
    const computing = deferredGroups !== groups;

    const effectiveActiveGroupId = groups.some((group) => group.id === activeGroupId)
      ? activeGroupId
      : 'all';

    const totalRules = useMemo(
      () => groups.reduce((sum, group) => sum + group.rules.length, 0),
      [groups],
    );

    const groupScope = useMemo(
      () =>
        effectiveActiveGroupId === 'all'
          ? groups
          : groups.filter((group) => group.id === effectiveActiveGroupId),
      [groups, effectiveActiveGroupId],
    );

    const rows = useMemo<ReplaceRuleRow[]>(() => {
      const filterArgs = {
        keyword: filter.keyword || undefined,
        mode: filter.mode === 'all' ? undefined : filter.mode,
        enabled:
          filter.status === 'all' ? undefined : filter.status === 'enabled',
      };
      const result: ReplaceRuleRow[] = [];
      for (const group of groupScope) {
        for (const rule of filterReplaceRules(group.rules, filterArgs)) {
          result.push({
            rule,
            groupId: group.id,
            groupName: group.name,
            indexInGroup: group.rules.indexOf(rule),
            totalInGroup: group.rules.length,
          });
        }
      }
      return result;
    }, [groupScope, filter]);

    const scopeRuleCount = useMemo(
      () => groupScope.reduce((sum, group) => sum + group.rules.length, 0),
      [groupScope],
    );

    const filtered =
      filter.keyword.trim() !== '' || filter.mode !== 'all' || filter.status !== 'all';

    const errors = useMemo(() => {
      const map: Record<string, string> = {};
      for (const row of rows) {
        const { rule } = row;
        if (rule.mode !== 'regex' || !rule.find) continue;
        const { error } = compileRule(rule);
        if (error) map[rule.id] = error;
      }
      return map;
    }, [rows]);

    const ruleLookup = useMemo(() => {
      const map = new Map<string, ReplaceRule>();
      for (const group of groups) {
        for (const rule of group.rules) map.set(rule.id, rule);
      }
      return (ruleId: string) => map.get(ruleId);
    }, [groups]);

    const previewResult = useMemo(
      () => previewReplaceGroupsDetailed(cues, deferredGroups),
      [cues, deferredGroups],
    );
    const previewItems = previewResult.items;

    const previewKey = previewItems.map((item) => item.cueId).join('|');
    const deselected =
      selection.key === previewKey ? selection.deselected : EMPTY_DESELECTED;
    const selected = useMemo(
      () =>
        new Set(
          previewItems
            .filter((item) => !deselected.has(item.cueId))
            .map((item) => item.cueId),
        ),
      [previewItems, deselected],
    );

    const selectedHitCount = useMemo(
      () =>
        previewItems
          .filter((item) => selected.has(item.cueId))
          .reduce((sum, item) => sum + item.hitCount, 0),
      [previewItems, selected],
    );

    useEffect(() => {
      onSelectionChange({ count: selected.size, hits: selectedHitCount });
    }, [selected.size, selectedHitCount, onSelectionChange]);

    const updateGroup = useCallback(
      (groupId: string, updater: (group: ReplaceRuleGroup) => ReplaceRuleGroup) => {
        onChangeGroups((prev) =>
          prev.map((group) => (group.id === groupId ? updater(group) : group)),
        );
      },
      [onChangeGroups],
    );

    const updateRule = useCallback(
      (groupId: string, ruleId: string, patch: Partial<Omit<ReplaceRule, 'id'>>) => {
        updateGroup(groupId, (group) => ({
          ...group,
          rules: group.rules.map((rule) =>
            rule.id === ruleId ? { ...rule, ...patch } : rule,
          ),
        }));
      },
      [updateGroup],
    );

    const moveRule = useCallback(
      (groupId: string, ruleId: string, delta: -1 | 1) => {
        updateGroup(groupId, (group) => {
          const index = group.rules.findIndex((rule) => rule.id === ruleId);
          const target = index + delta;
          if (index < 0 || target < 0 || target >= group.rules.length) return group;
          const rules = [...group.rules];
          [rules[index], rules[target]] = [rules[target], rules[index]];
          return { ...group, rules };
        });
      },
      [updateGroup],
    );

    const deleteRule = useCallback(
      (groupId: string, ruleId: string) => {
        updateGroup(groupId, (group) => ({
          ...group,
          rules: group.rules.filter((rule) => rule.id !== ruleId),
        }));
      },
      [updateGroup],
    );

    const addRule = useCallback(() => {
      if (totalRules >= MAX_REPLACE_RULES) return;
      const targetGroup =
        effectiveActiveGroupId !== 'all'
          ? groups.find((group) => group.id === effectiveActiveGroupId)
          : groups[0];

      if (!targetGroup) {
        const created = createEmptyReplaceRuleGroup({
          name: DEFAULT_REPLACE_GROUP_NAME,
          rules: [createEmptyReplaceRule()],
        });
        onChangeGroups((prev) => [...prev, created]);
        setActiveGroupId(created.id);
        return;
      }

      updateGroup(targetGroup.id, (group) => ({
        ...group,
        enabled: true,
        rules: [...group.rules, createEmptyReplaceRule()],
      }));
    }, [effectiveActiveGroupId, groups, onChangeGroups, totalRules, updateGroup]);

    const toggleGroup = useCallback(
      (groupId: string, enabled: boolean) => {
        updateGroup(groupId, (group) => ({ ...group, enabled }));
      },
      [updateGroup],
    );

    const createGroup = useCallback(
      (name: string) => {
        if (groups.length >= MAX_REPLACE_GROUPS) return;
        const created = createEmptyReplaceRuleGroup({ name });
        onChangeGroups((prev) => [...prev, created]);
        setActiveGroupId(created.id);
      },
      [groups.length, onChangeGroups],
    );

    const renameGroup = useCallback(
      (groupId: string, name: string) => {
        updateGroup(groupId, (group) => ({ ...group, name }));
      },
      [updateGroup],
    );

    const deleteGroup = useCallback(
      (groupId: string) => {
        onChangeGroups((prev) => prev.filter((group) => group.id !== groupId));
        if (effectiveActiveGroupId === groupId) setActiveGroupId('all');
      },
      [effectiveActiveGroupId, onChangeGroups],
    );

    const importGroups = useCallback(
      (text: string): string => {
        const result = importReplaceRuleGroupsJson(text, groups);
        if (!result.ok) return `导入失败：${result.error}`;
        onChangeGroups(() => result.groups);
        const parts = [
          `已导入 ${result.importedGroupCount} 组 / ${result.importedRuleCount} 条规则`,
        ];
        if (result.skippedRuleCount > 0) parts.push(`跳过 ${result.skippedRuleCount} 条无效规则`);
        if (result.renamedGroupCount > 0) parts.push(`${result.renamedGroupCount} 组 ID 冲突已重命名`);
        return parts.join('，');
      },
      [groups, onChangeGroups],
    );

    const exportGroups = useCallback(
      (groupIds?: readonly string[]) => {
        const json = exportReplaceRuleGroupsJson(groups, groupIds ? { groupIds } : {});
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `replace-rule-groups-${new Date().toISOString().slice(0, 10)}.json`;
        anchor.click();
        URL.revokeObjectURL(url);
      },
      [groups],
    );

    const toggleSelected = (cueId: string) =>
      setSelection((prev) => {
        const next = new Set(prev.key === previewKey ? prev.deselected : []);
        if (next.has(cueId)) next.delete(cueId);
        else next.add(cueId);
        return { key: previewKey, deselected: next };
      });

    const selectAll = () => setSelection({ key: previewKey, deselected: new Set() });
    const selectNone = () =>
      setSelection({
        key: previewKey,
        deselected: new Set(previewItems.map((item) => item.cueId)),
      });
    const invert = () =>
      setSelection({
        key: previewKey,
        deselected: new Set(
          previewItems
            .filter((item) => selected.has(item.cueId))
            .map((item) => item.cueId),
        ),
      });

    const applySelected = useCallback(() => {
      const edits = buildReplaceEdits(previewItems, selected);
      if (Object.keys(edits).length === 0) return;
      onApply(edits, '批量替换');
      setSelection({ key: '', deselected: new Set() });
    }, [previewItems, selected, onApply]);

    useImperativeHandle(ref, () => ({ applySelected }), [applySelected]);

    const canAddRule = totalRules < MAX_REPLACE_RULES;
    const canCreateGroup = groups.length < MAX_REPLACE_GROUPS;

    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
        <ReplaceGroupMobileBar
          groups={groups}
          activeGroupId={effectiveActiveGroupId}
          onSelect={setActiveGroupId}
          onToggleGroup={toggleGroup}
          onCreate={createGroup}
          onRename={renameGroup}
          onDelete={deleteGroup}
          onImportText={importGroups}
          onExport={exportGroups}
          totalRules={totalRules}
          canCreate={canCreateGroup}
        />

        <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
          <ReplaceGroupSidebar
            groups={groups}
            activeGroupId={effectiveActiveGroupId}
            onSelect={setActiveGroupId}
            onToggleGroup={toggleGroup}
            onCreate={createGroup}
            onRename={renameGroup}
            onDelete={deleteGroup}
            onImportText={importGroups}
            onExport={exportGroups}
            totalRules={totalRules}
            canCreate={canCreateGroup}
            onInnerLayerChange={handleSidebarInnerLayer}
          />

          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex min-h-0 flex-[56] flex-col">
              <ReplaceRuleTable
                rows={rows}
                totalCount={scopeRuleCount}
                filter={filter}
                onFilterChange={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
                filtered={filtered}
                errors={errors}
                showGroup={effectiveActiveGroupId === 'all'}
                onUpdate={updateRule}
                onMove={moveRule}
                onDelete={deleteRule}
                onAdd={addRule}
                canAdd={canAddRule}
                onInnerLayerChange={handleTableInnerLayer}
              />
            </div>

            <div
              className={[
                'flex min-h-0 flex-col',
                previewExpanded ? 'flex-[44]' : 'flex-none',
              ].join(' ')}
            >
              <ReplaceDiffPreview
                items={previewItems}
                selected={selected}
                onToggle={toggleSelected}
                onSelectAll={selectAll}
                onSelectNone={selectNone}
                onInvert={invert}
                emptyHint="当前规则集没有产生任何改动"
                collapsible
                expanded={previewExpanded}
                onToggleExpanded={() => setPreviewExpanded((value) => !value)}
                computing={computing}
                ruleLookup={ruleLookup}
                showRuleChips
              />
            </div>
          </div>
        </div>
      </div>
    );
  },
);
