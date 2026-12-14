import { describe, expect, it } from 'vitest';
import { previewChangeCasing } from '@/modules/cleaner/changeCasingEngine';
import { SubtitleCue } from '@/modules/cleaner/cleanEngine';
import {
  applyManualOverrides,
  applySplitPartOverrides,
  countAppliedManualOverrides,
  listAppliedManualOverrideIds,
  pruneSplitPartOverrides,
  type ManualOverridesMap,
} from '@/modules/cleaner/manualOverrides';
import {
  applyReplaceTextEdits,
  buildReplaceEdits,
  previewReplaceDetailed,
  type ReplaceRule,
} from '@/modules/cleaner/replaceEngine';
import {
  applySubtitleSplits,
  detectItalicMixedSplit,
  isSplitSpecCurrent,
  type FileSplitsMap,
  type SubtitleSplitSpec,
} from '@/modules/cleaner/subtitleSplit';

const TIMESTAMP = '00:25:26,000 --> 00:25:28,000';

function cue(cueId: string, index: number, lines: string[]): SubtitleCue {
  return { cueId, index, timestamp: TIMESTAMP, lines };
}

function tagRule(id: string, find: string): ReplaceRule {
  return { id, enabled: true, find, replace: '', mode: 'plain', note: '' };
}

const REMOVE_TAGS: ReplaceRule[] = [tagRule('r-open', '<i>'), tagRule('r-close', '</i>')];

/**
 * 与 CleanerWorkspace 一致的纯函数管线：
 * 1B 后父条手改 → 拆分 → 后置子段手改 → 1C 重排前输入 / 精确回写基准。
 */
function compose(
  preManualCues: readonly SubtitleCue[],
  overrides: ManualOverridesMap,
  splits: FileSplitsMap,
) {
  const manualCues = applyManualOverrides(preManualCues, overrides);
  const splitResult = applySubtitleSplits(manualCues, splits);
  const splitBaseCues = splitResult.cues;
  const replaceInputCues = applySplitPartOverrides(splitBaseCues, overrides);

  const preManualById = new Map(preManualCues.map((item) => [item.cueId, item]));
  const splitBaseById = new Map(splitBaseCues.map((item) => [item.cueId, item]));
  const replaceBaseCues = splitBaseCues.map((item) => {
    if (item.splitGroupId != null) return splitBaseById.get(item.cueId) ?? item;
    return preManualById.get(item.cueId) ?? item;
  });

  // 与 CleanerWorkspace 一致：卡片徽章基于 replaceBaseCues，
  // 文件级计数取「父条生效手改 ∪ 当前生效子段手改」，休眠子段不计入。
  const cardAppliedIds = listAppliedManualOverrideIds(replaceBaseCues, overrides);
  const fileLevelIds = new Set([
    ...listAppliedManualOverrideIds(preManualCues, overrides),
    ...listAppliedManualOverrideIds(
      splitBaseCues.filter((item) => item.splitGroupId != null),
      overrides,
    ),
  ]);

  return {
    manualCues,
    splitResult,
    splitBaseCues,
    replaceInputCues,
    replaceBaseCues,
    manualAppliedCount: fileLevelIds.size,
    appliedManualCueIds: cardAppliedIds,
    fileAppliedManualCueIds: fileLevelIds,
    cardManualAppliedCount: countAppliedManualOverrides(replaceBaseCues, overrides),
  };
}

function nursingSetup() {
  const parent = cue('15', 1, ['<i>- Nursing supervisor</i> Okay']);
  const detected = detectItalicMixedSplit(parent.lines);
  expect(detected).not.toBeNull();
  const spec: SubtitleSplitSpec = {
    cueId: '15',
    parts: detected!.parts,
    baseLines: [...parent.lines],
    mode: 'batch-italic',
    autoClosedItalic: detected!.autoClosedItalic || undefined,
  };
  return { parent, spec, splits: { 15: spec } as FileSplitsMap };
}

describe('split part overrides - replace pipeline', () => {
  it('removes italic tags from the first split part without making the split stale', () => {
    const { parent, spec, splits } = nursingSetup();

    const initial = compose([parent], {}, splits);
    expect(initial.splitResult.appliedCount).toBe(1);
    expect(initial.replaceInputCues.map((item) => item.cueId)).toEqual(['15~s0', '15~s1']);

    const preview = previewReplaceDetailed(initial.replaceInputCues, REMOVE_TAGS);
    expect(preview.items).toHaveLength(1);
    expect(preview.items[0]).toMatchObject({
      cueId: '15~s0',
      splitPartIndex: 0,
      splitPartCount: 2,
      after: '- Nursing supervisor',
    });

    const edits = buildReplaceEdits(
      preview.items,
      new Set(preview.items.map((item) => item.cueId)),
    );
    const applied = applyReplaceTextEdits(initial.replaceBaseCues, {}, edits);
    expect(applied.appliedCount).toBe(1);
    expect(applied.overrides).toEqual({ '15~s0': { lines: ['- Nursing supervisor'] } });

    const next = compose([parent], applied.overrides, splits);
    // 拆分仍然有效：关键修复点
    expect(next.splitResult.appliedCount).toBe(1);
    expect(next.splitResult.staleCueIds).toEqual([]);
    expect(isSplitSpecCurrent(next.manualCues[0], spec)).toBe(true);
    expect(next.replaceInputCues[0].lines).toEqual(['- Nursing supervisor']);
    expect(next.replaceInputCues[1].lines).toEqual(['Okay']);
    expect(next.replaceInputCues).toHaveLength(2);
  });

  it('keeps replaceInputCues, 1C final cues, review segments and badges in sync', () => {
    const { parent, splits } = nursingSetup();
    const initial = compose([parent], {}, splits);
    const preview = previewReplaceDetailed(initial.replaceInputCues, REMOVE_TAGS);
    const edits = buildReplaceEdits(preview.items, new Set(['15~s0']));
    const applied = applyReplaceTextEdits(initial.replaceBaseCues, {}, edits);
    const next = compose([parent], applied.overrides, splits);

    // 1C 重排输入与最终输出均反映子段替换
    const finalCues = next.replaceInputCues;
    expect(finalCues[0].lines).toEqual(['- Nursing supervisor']);
    expect(finalCues[1].lines).toEqual(['Okay']);

    // 对照视图右侧：展开后复用子段覆写
    const reviewExpanded = applySplitPartOverrides(next.splitBaseCues, applied.overrides);
    expect(reviewExpanded.map((item) => item.lines.join('\n'))).toEqual([
      '- Nursing supervisor',
      'Okay',
    ]);

    // 徽章 / 计数：仅统计当前生效的子段手改
    expect(next.appliedManualCueIds.has('15~s0')).toBe(true);
    expect(next.appliedManualCueIds.has('15~s1')).toBe(false);
    expect(next.manualAppliedCount).toBe(1);
  });

  it('merges a single batch replace hitting both a normal cue and a split part', () => {
    const plain = cue('3', 1, ['teh cat']);
    const parent = cue('15', 2, ['<i>- Nursing supervisor</i> Okay']);
    const detected = detectItalicMixedSplit(parent.lines)!;
    const splits: FileSplitsMap = {
      15: {
        cueId: '15',
        parts: detected.parts,
        baseLines: [...parent.lines],
        mode: 'batch-italic',
      },
    };
    const initial = compose([plain, parent], {}, splits);
    const rules: ReplaceRule[] = [
      ...REMOVE_TAGS,
      { id: 'r-teh', enabled: true, find: 'teh', replace: 'the', mode: 'plain', note: '' },
    ];
    const preview = previewReplaceDetailed(initial.replaceInputCues, rules);
    const edits = buildReplaceEdits(
      preview.items,
      new Set(preview.items.map((item) => item.cueId)),
    );

    const applied = applyReplaceTextEdits(initial.replaceBaseCues, {}, edits);
    expect(applied.overrides).toMatchObject({
      3: { lines: ['the cat'] },
      '15~s0': { lines: ['- Nursing supervisor'] },
    });

    const next = compose([plain, parent], applied.overrides, splits);
    expect(next.splitResult.appliedCount).toBe(1);
    expect(next.manualAppliedCount).toBe(2);
    expect(next.replaceInputCues.map((item) => item.lines.join('\n'))).toEqual([
      'the cat',
      '- Nursing supervisor',
      'Okay',
    ]);
  });

  it('converges and removes the child override after reverting to the split original', () => {
    const { parent, spec, splits } = nursingSetup();
    const initial = compose([parent], { '15~s0': { lines: ['- Nursing supervisor'] } }, splits);
    expect(initial.manualAppliedCount).toBe(1);

    const reverted = applyReplaceTextEdits(
      initial.replaceBaseCues,
      { '15~s0': { lines: ['- Nursing supervisor'] } },
      { '15~s0': spec.parts[0] },
    );
    expect(reverted.appliedCount).toBe(1);
    expect(reverted.overrides['15~s0']).toBeUndefined();

    const next = compose([parent], reverted.overrides, splits);
    expect(next.splitResult.appliedCount).toBe(1);
    expect(next.replaceInputCues[0].lines).toEqual(spec.parts[0].split('\n'));
    expect(next.manualAppliedCount).toBe(0);
  });

  it('restores split originals after clearing all manual overrides while keeping the split', () => {
    const { parent, spec, splits } = nursingSetup();
    const next = compose([parent], {}, splits);
    expect(next.splitResult.appliedCount).toBe(1);
    expect(next.replaceInputCues.map((item) => item.lines.join('\n'))).toEqual(
      spec.parts,
    );
    expect(next.manualAppliedCount).toBe(0);
  });
});

describe('split part overrides - split lifecycle', () => {
  it('ignores dormant child overrides after undoing a split and restores them on redo', () => {
    const { parent, splits } = nursingSetup();
    const overrides: ManualOverridesMap = {
      '15~s0': { lines: ['- Nursing supervisor'] },
    };

    const undone = compose([parent], overrides, {});
    expect(undone.replaceInputCues).toHaveLength(1);
    expect(undone.replaceInputCues[0].lines).toEqual(parent.lines);
    expect(undone.manualAppliedCount).toBe(0);
    expect(undone.appliedManualCueIds.size).toBe(0);
    // 撤销不物理删除 key
    expect(overrides['15~s0']).toBeDefined();

    const redone = compose([parent], overrides, splits);
    expect(redone.splitResult.appliedCount).toBe(1);
    expect(redone.replaceInputCues[0].lines).toEqual(['- Nursing supervisor']);
    expect(redone.manualAppliedCount).toBe(1);
  });

  it('prunes old child overrides when re-splitting with changed parts', () => {
    const { parent, splits } = nursingSetup();
    const overrides: ManualOverridesMap = {
      '15~s0': { lines: ['- Nursing supervisor'] },
    };

    const nextParts = ['<i>- Nursing supervisor</i>', 'Okay', 'Again'];
    const pruned = pruneSplitPartOverrides(overrides, ['15']);
    expect(pruned).toEqual({});

    const nextSplits: FileSplitsMap = {
      15: {
        cueId: '15',
        parts: nextParts,
        baseLines: [...parent.lines],
        mode: 'batch-italic',
      },
    };
    const composed = compose([parent], pruned, nextSplits);
    expect(composed.splitResult.appliedCount).toBe(1);
    expect(composed.replaceInputCues.map((item) => item.lines.join('\n'))).toEqual(nextParts);
    expect(composed.manualAppliedCount).toBe(0);

    // 未变化的父条重拆分不会误删其他父条的子段手改
    const other = pruneSplitPartOverrides(
      { '15~s0': { lines: ['A'] }, '16~s0': { lines: ['B'] } },
      ['16'],
    );
    expect(other).toEqual({ '15~s0': { lines: ['A'] } });
    expect(splits[15]).toBeDefined();
  });
});

describe('split part overrides - parent edits before splitting', () => {
  function editedParentSetup() {
    const original = cue('15', 1, ['<i>- Nursing supervisor</i> Okay']);
    const editedLines = ['<i>- Nurse manager</i> Okay'];
    const overrides: ManualOverridesMap = { 15: { lines: editedLines } };
    const detected = detectItalicMixedSplit(editedLines)!;
    const splits: FileSplitsMap = {
      15: {
        cueId: '15',
        parts: detected.parts,
        baseLines: [...editedLines],
        mode: 'manual-offset',
      },
    };
    return { original, editedLines, overrides, splits };
  }

  it('keeps counting an applied parent edit after the parent is split', () => {
    const { original, overrides, splits } = editedParentSetup();
    const composed = compose([original], overrides, splits);

    expect(composed.splitResult.appliedCount).toBe(1);
    expect(composed.replaceInputCues.map((item) => item.cueId)).toEqual(['15~s0', '15~s1']);
    // 父条 key 已展开为子段，卡片级基准不再包含它
    expect(composed.cardManualAppliedCount).toBe(0);
    // 文件级计数仍保留生效的父条手改
    expect(composed.manualAppliedCount).toBe(1);
    expect(composed.fileAppliedManualCueIds.has('15')).toBe(true);
    expect(composed.replaceInputCues[0].lines).toEqual(['<i>- Nurse manager</i>']);
  });

  it('adds a child replacement on top of the parent edit without losing either count', () => {
    const { original, overrides, splits } = editedParentSetup();
    const withChild: ManualOverridesMap = {
      ...overrides,
      '15~s0': { lines: ['- Nurse manager'] },
    };
    const composed = compose([original], withChild, splits);

    expect(composed.manualAppliedCount).toBe(2);
    expect(composed.cardManualAppliedCount).toBe(1);
    expect(composed.appliedManualCueIds.has('15~s0')).toBe(true);
    expect(composed.replaceInputCues[0].lines).toEqual(['- Nurse manager']);
    expect(composed.replaceInputCues[1].lines).toEqual(['Okay']);
  });

  it('stops counting dormant child overrides after undoing the split', () => {
    const { original, overrides } = editedParentSetup();
    const withChild: ManualOverridesMap = {
      ...overrides,
      '15~s0': { lines: ['- Nurse manager'] },
    };
    const undone = compose([original], withChild, {});

    // 父条手改仍生效；休眠的 ~s0 不再计入
    expect(undone.manualAppliedCount).toBe(1);
    expect(undone.fileAppliedManualCueIds.has('15')).toBe(true);
    expect(undone.fileAppliedManualCueIds.has('15~s0')).toBe(false);
    // 撤销后父条回归为普通条，卡片级基准重新命中父条手改
    expect(undone.cardManualAppliedCount).toBe(1);
    expect(undone.appliedManualCueIds.has('15')).toBe(true);
    expect(undone.replaceInputCues[0].lines).toEqual(['<i>- Nurse manager</i> Okay']);
  });
});

describe('split part overrides - change casing', () => {
  it('applies casing to split parts, keeps the split and carries part metadata', () => {
    const parent = cue('20', 1, ['THE FIRST PART SECOND PART']);
    const splits: FileSplitsMap = {
      20: {
        cueId: '20',
        parts: ['THE FIRST PART', 'SECOND PART'],
        baseLines: [...parent.lines],
        mode: 'manual-offset',
      },
    };

    const initial = compose([parent], {}, splits);
    expect(initial.splitResult.appliedCount).toBe(1);

    const preview = previewChangeCasing(initial.replaceInputCues);
    expect(preview.length).toBe(2);
    expect(preview.map((item) => item.cueId)).toEqual(['20~s0', '20~s1']);
    expect(preview.map((item) => item.splitPartIndex)).toEqual([0, 1]);
    expect(preview.map((item) => item.splitPartCount)).toEqual([2, 2]);

    const edits = Object.fromEntries(preview.map((item) => [item.cueId, item.after]));
    const applied = applyReplaceTextEdits(initial.replaceBaseCues, {}, edits);
    expect(applied.appliedCount).toBe(2);

    const next = compose([parent], applied.overrides, splits);
    expect(next.splitResult.appliedCount).toBe(1);
    expect(next.splitResult.staleCueIds).toEqual([]);
    expect(next.replaceInputCues.map((item) => item.lines.join('\n'))).toEqual(
      preview.map((item) => item.after),
    );
    expect(next.replaceInputCues.map((item) => item.splitPartIndex)).toEqual([0, 1]);
    expect(next.replaceInputCues.map((item) => item.splitPartCount)).toEqual([2, 2]);
    expect(next.manualAppliedCount).toBe(2);
  });
});
