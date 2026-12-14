import { describe, expect, it } from 'vitest';
import { serializeSubtitleCues, SubtitleCue } from '@/modules/cleaner/cleanEngine';
import { reorderSubtitleCues } from '@/modules/cleaner/lyricReorderEngine';
import {
  applyManualOverrides,
  ManualOverridesMap,
} from '@/modules/cleaner/manualOverrides';
import { computeQaErrors } from '@/modules/cleaner/subtitleQa';
import {
  applySubtitleSplits,
  buildSplitProjectionView,
  computeSplitIndexProjection,
  detectDialogueSplit,
  detectItalicMixedSplit,
  FileSplitsMap,
  isLyricLikeCue,
  previewBatchSplit,
  resolveReviewBlockActions,
  splitCueTextAtLine,
  splitCueTextAtOffset,
  SPLIT_PRESETS,
  SubtitleSplitSpec,
} from '@/modules/cleaner/subtitleSplit';

function cue(
  cueId: string,
  index: number,
  lines: string[],
  timestamp = '00:00:01,000 --> 00:00:03,000',
): SubtitleCue {
  return { cueId, index, timestamp, lines };
}

function splitSpec(
  cueId: string,
  parts: string[],
  baseLines: string[],
  mode: SubtitleSplitSpec['mode'] = 'manual-line',
): SubtitleSplitSpec {
  return { cueId, parts, baseLines, mode };
}

describe('subtitleSplit - single cue offset splitting', () => {
  it('splits at an offset and trims both sides, swallowing boundary newlines', () => {
    const result = splitCueTextAtOffset('Hello\n\nworld', 7);

    expect(result).toEqual({
      ok: true,
      parts: ['Hello', 'world'],
      autoClosedItalic: false,
    });
  });

  it('closes and reopens italic when the cut falls inside an italic span', () => {
    const result = splitCueTextAtOffset('<i>Hello world</i>', 8);

    expect(result).toEqual({
      ok: true,
      parts: ['<i>Hello</i>', '<i>world</i>'],
      autoClosedItalic: true,
    });
  });

  it('does not create an empty italic pair when the close tag starts the right side', () => {
    const result = splitCueTextAtOffset('<i>Hello</i> world', 8);

    expect(result).toEqual({
      ok: true,
      parts: ['<i>Hello</i>', 'world'],
      autoClosedItalic: true,
    });
  });

  it('rejects empty or tag-only sides', () => {
    expect(splitCueTextAtOffset('Hello', 0)).toEqual({
      ok: false,
      reason: '拆分点两侧都需要有文字',
    });
    expect(splitCueTextAtOffset('Hello', 5)).toEqual({
      ok: false,
      reason: '拆分点两侧都需要有文字',
    });
    expect(splitCueTextAtOffset('<i>Hello</i>', 3).ok).toBe(false);
    expect(splitCueTextAtOffset('Hello <i></i>', 6).ok).toBe(false);
  });

  it('snaps an offset inside a tag to the nearest tag boundary', () => {
    expect(splitCueTextAtOffset('Hello<i>World</i>', 7)).toEqual({
      ok: true,
      parts: ['Hello', '<i>World</i>'],
      autoClosedItalic: true,
    });
    expect(splitCueTextAtOffset('Hello<i>World</i>!', 15)).toEqual({
      ok: true,
      parts: ['Hello<i>World</i>', '!'],
      autoClosedItalic: false,
    });
  });

  it('rejects offsets inside unclosed tag fragments instead of producing broken tags', () => {
    expect(splitCueTextAtOffset('Hello <i', 8)).toEqual({
      ok: false,
      reason: '拆分点不能落在标签内部',
    });
  });

  it('auto-closes an unclosed italic on the right part', () => {
    expect(splitCueTextAtOffset('<i>Hello</i> <i>world', 12)).toEqual({
      ok: true,
      parts: ['<i>Hello</i>', '<i>world</i>'],
      autoClosedItalic: true,
    });
  });
});

describe('subtitleSplit - single cue line splitting', () => {
  it('splits after the requested line and trims boundary lines', () => {
    expect(splitCueTextAtLine(['  Line 1  ', '', 'Line 2'], 0)).toEqual({
      ok: true,
      parts: ['Line 1', 'Line 2'],
      autoClosedItalic: false,
    });
  });

  it('rejects out-of-range split positions', () => {
    expect(splitCueTextAtLine(['Only line'], 0).ok).toBe(false);
    expect(splitCueTextAtLine(['A', 'B'], -1).ok).toBe(false);
    expect(splitCueTextAtLine(['A', 'B'], 1).ok).toBe(false);
  });

  it('auto-completes italic tags spanning the split line boundary', () => {
    expect(splitCueTextAtLine(['<i>Line 1', 'Line 2</i>'], 0)).toEqual({
      ok: true,
      parts: ['<i>Line 1</i>', '<i>Line 2</i>'],
      autoClosedItalic: true,
    });
  });
});

describe('subtitleSplit - italic mixed detection', () => {
  it('splits a single line that mixes italic dialogue and plain text', () => {
    expect(
      detectItalicMixedSplit([
        '<i>- So if I am calling the right number</i> Please please please',
      ]),
    ).toEqual({
      parts: [
        '<i>- So if I am calling the right number</i>',
        'Please please please',
      ],
      autoClosedItalic: false,
    });
  });

  it('groups consecutive italic and plain lines while preserving order', () => {
    expect(
      detectItalicMixedSplit(['<i>Line 1</i>', 'Line 2', 'Line 3']),
    ).toEqual({
      parts: ['<i>Line 1</i>', 'Line 2\nLine 3'],
      autoClosedItalic: false,
    });
  });

  it('splits multiple inline italic runs into ordered parts', () => {
    expect(detectItalicMixedSplit(['<i>A</i> plain <i>B</i>'])).toEqual({
      parts: ['<i>A</i>', 'plain', '<i>B</i>'],
      autoClosedItalic: false,
    });
  });

  it('does not mis-detect fully italic cues', () => {
    expect(detectItalicMixedSplit(['<i>Line 1', 'Line 2</i>'])).toBeNull();
    expect(detectItalicMixedSplit(['<i>Line 1</i>', '<i>Line 2</i>'])).toBeNull();
    expect(detectItalicMixedSplit(['<i>Only line</i>'])).toBeNull();
  });

  it('does not mis-detect fully plain cues', () => {
    expect(detectItalicMixedSplit(['Line 1', 'Line 2'])).toBeNull();
  });

  it('does not split isolated punctuation or speaker dashes into their own cue', () => {
    expect(detectItalicMixedSplit(['<i>Hello</i>.'])).toBeNull();
    expect(detectItalicMixedSplit(['<i>Wait</i>?'])).toBeNull();
    expect(detectItalicMixedSplit(['- <i>Hello</i>'])).toBeNull();
    expect(detectItalicMixedSplit(['<i>...</i> —'])).toBeNull();
  });

  it('keeps a leading speaker dash and inline quotes attached to their neighbor', () => {
    expect(detectItalicMixedSplit(['- <i>Hello</i>', 'World'])).toEqual({
      parts: ['- <i>Hello</i>', 'World'],
      autoClosedItalic: false,
    });
    expect(detectItalicMixedSplit(['"<i>Hello</i>" he said'])).toEqual({
      parts: ['"<i>Hello</i>', '" he said'],
      autoClosedItalic: false,
    });
  });

  it('folds punctuation between consecutive italic lines without splitting them', () => {
    expect(
      detectItalicMixedSplit(['<i>Hello</i>!', '<i>World</i>', 'Okay']),
    ).toEqual({
      parts: ['<i>Hello</i>!\n<i>World</i>', 'Okay'],
      autoClosedItalic: false,
    });
  });

  it('merges consecutive italic lines into a single part', () => {
    expect(
      detectItalicMixedSplit(['<i>Line 1</i>', '<i>Line 2</i>', 'Plain']),
    ).toEqual({
      parts: ['<i>Line 1</i>\n<i>Line 2</i>', 'Plain'],
      autoClosedItalic: false,
    });
  });
});

describe('subtitleSplit - dialogue detection', () => {
  it('splits two speakers and preserves dashes by default', () => {
    expect(detectDialogueSplit(['- Hello', '- 你好'])).toEqual({
      parts: ['- Hello', '- 你好'],
      autoClosedItalic: false,
    });
  });

  it('splits three speakers into three parts', () => {
    expect(detectDialogueSplit(['- A', '- B', '– C'])).toEqual({
      parts: ['- A', '- B', '– C'],
      autoClosedItalic: false,
    });
  });

  it('attaches continuation lines to the previous speaker', () => {
    expect(detectDialogueSplit(['- Hello', 'my friend', '- Bye'])).toEqual({
      parts: ['- Hello\nmy friend', '- Bye'],
      autoClosedItalic: false,
    });
  });

  it('strips the speaker dash when requested', () => {
    expect(
      detectDialogueSplit(['- Hello', '- 你好'], { stripDash: true }),
    ).toEqual({
      parts: ['Hello', '你好'],
      autoClosedItalic: false,
    });
  });

  it('supports a leading <i> before the dash and closes cross-part italic', () => {
    expect(detectDialogueSplit(['<i>- Hello', '- 你好</i>'])).toEqual({
      parts: ['<i>- Hello</i>', '<i>- 你好</i>'],
      autoClosedItalic: true,
    });
  });

  it('ignores cues without at least two speaker lines', () => {
    expect(detectDialogueSplit(['Hello', 'world'])).toBeNull();
    expect(detectDialogueSplit(['- Only one speaker', 'still one'])).toBeNull();
    expect(detectDialogueSplit(['- only line'])).toBeNull();
  });
});

describe('subtitleSplit - lyric detection and batch preview', () => {
  it('marks cues containing any project lyric symbol', () => {
    expect(isLyricLikeCue(['♪ La la la ♪'])).toBe(true);
    expect(isLyricLikeCue(['<i>♫ music</i>'])).toBe(true);
    expect(isLyricLikeCue(['Plain dialogue'])).toBe(false);
  });

  it('previews matches in preset priority order and marks lyrics', () => {
    const cues = [
      cue('lyric', 1, ['<i>♪ sing</i> along']),
      cue('dialogue', 2, ['- Hello', '- 你好']),
      cue('english-dashes', 3, ['<i>Hi</i> there']),
      cue('plain', 4, ['Just text']),
    ];

    const { previews } = previewBatchSplit(cues, {
      presets: ['italic-mixed', 'dialogue'],
    });

    expect(previews.map((item) => item.cueId)).toEqual([
      'lyric',
      'dialogue',
      'english-dashes',
    ]);
    expect(previews[0]).toMatchObject({
      originalIndex: 1,
      start: '00:00:01,000',
      end: '00:00:03,000',
      matchedPreset: 'italic-mixed',
      isLyric: true,
      autoClosedItalic: false,
    });
    expect(previews[1]).toMatchObject({
      cueId: 'dialogue',
      matchedPreset: 'dialogue',
      isLyric: false,
      parts: ['- Hello', '- 你好'],
    });
    expect(previews[2]).toMatchObject({
      cueId: 'english-dashes',
      matchedPreset: 'italic-mixed',
      parts: ['<i>Hi</i>', 'there'],
    });
  });

  it('moves parents that already have a split plan into alreadySplit and honors stripDialogueDash', () => {
    const cues = [cue('a', 1, ['- Hello', '- 你好']), cue('b', 2, ['– Hi', '– 再见'])];
    const existingSplits: FileSplitsMap = {
      a: splitSpec('a', ['- Hello', '- 你好'], ['- Hello', '- 你好'], 'batch-dialogue'),
    };

    const { previews, alreadySplit } = previewBatchSplit(cues, {
      presets: ['dialogue'],
      stripDialogueDash: true,
      existingSplits,
    });

    expect(previews).toHaveLength(1);
    expect(previews[0]).toMatchObject({
      cueId: 'b',
      parts: ['Hi', '再见'],
    });
    expect(alreadySplit).toHaveLength(1);
    expect(alreadySplit[0]).toMatchObject({
      cueId: 'a',
      originalIndex: 1,
      matchedPreset: 'dialogue',
      parts: ['- Hello', '- 你好'],
    });
  });

  it('exposes preset metadata for UI configuration', () => {
    expect(SPLIT_PRESETS.map((preset) => preset.id)).toEqual(['italic-mixed', 'dialogue']);
    expect(SPLIT_PRESETS.every((preset) => preset.label && preset.description)).toBe(true);
  });
});

describe('subtitleSplit - index projection', () => {
  it('projects indices with cumulative added counts', () => {
    const cues = [
      cue('one', 1, ['a']),
      cue('two', 2, ['b']),
      cue('three', 3, ['c']),
    ];

    const projection = computeSplitIndexProjection(cues, {
      two: ['b1', 'b2'],
    });

    expect(projection.entries).toEqual([
      {
        cueId: 'one',
        originalIndex: 1,
        precedingAddedCount: 0,
        projectedStartIndex: 1,
        projectedIndices: [1],
      },
      {
        cueId: 'two',
        originalIndex: 2,
        precedingAddedCount: 0,
        projectedStartIndex: 2,
        projectedIndices: [2, 3],
      },
      {
        cueId: 'three',
        originalIndex: 3,
        precedingAddedCount: 1,
        projectedStartIndex: 4,
        projectedIndices: [4],
      },
    ]);
    expect(projection).toMatchObject({
      hitCount: 1,
      selectedCount: 2,
      addedCueCount: 1,
      totalBefore: 3,
      totalAfter: 4,
    });
  });

  it('treats fewer than two selected parts as unsplit', () => {
    const projection = computeSplitIndexProjection([cue('one', 1, ['a'])], {
      one: ['a'],
    });

    expect(projection.hitCount).toBe(0);
    expect(projection.addedCueCount).toBe(0);
    expect(projection.entries[0].projectedIndices).toEqual([1]);
  });
});

describe('subtitleSplit - batch projection with existing splits', () => {
  const cues = (): SubtitleCue[] => [
    cue('a', 1, ['<i>Hi</i> there']),
    cue('b', 2, ['- Hello', '- 你好']),
    cue('c', 3, ['Tail']),
  ];

  const existing: FileSplitsMap = {
    b: splitSpec('b', ['- Hello', '- 你好'], ['- Hello', '- 你好'], 'batch-dialogue'),
  };

  it('counts valid existing splits in totals and index shifts', () => {
    const view = buildSplitProjectionView(cues(), {}, existing);

    expect(view.existingAddedCount).toBe(1);
    expect(view.newAddedCueCount).toBe(0);
    expect(view.totalBefore).toBe(4);
    expect(view.projection.totalAfter).toBe(4);
    expect(view.projection.entries[1].projectedIndices).toEqual([2, 3]);
    expect(view.projection.entries[2].projectedStartIndex).toBe(4);
    expect(view.projection.entries[2].precedingAddedCount).toBe(1);
  });

  it('merges this batch selection on top of existing split additions', () => {
    const view = buildSplitProjectionView(
      cues(),
      { a: ['<i>Hi</i>', 'there'] },
      existing,
    );

    expect(view.newAddedCueCount).toBe(1);
    expect(view.totalBefore).toBe(4);
    expect(view.projection.totalAfter).toBe(5);
    expect(view.projection.entries[0].projectedIndices).toEqual([1, 2]);
    expect(view.projection.entries[2].projectedStartIndex).toBe(5);
    expect(view.projection.entries[2].precedingAddedCount).toBe(2);
  });

  it('ignores stale existing splits whose parent text changed', () => {
    const stale: FileSplitsMap = {
      b: splitSpec('b', ['- Hello', '- 你好'], ['old text'], 'batch-dialogue'),
    };
    const view = buildSplitProjectionView(cues(), {}, stale);

    expect(view.existingAddedCount).toBe(0);
    expect(view.totalBefore).toBe(3);
  });

  it('re-detects a parent whose existing split became stale', () => {
    const { previews, alreadySplit } = previewBatchSplit([cue('a', 1, ['<i>Hi</i> there'])], {
      presets: ['italic-mixed'],
      existingSplits: { a: splitSpec('a', ['<i>Old</i>', 'x'], ['changed']) },
    });

    expect(alreadySplit).toHaveLength(0);
    expect(previews).toHaveLength(1);
    expect(previews[0].parts).toEqual(['<i>Hi</i>', 'there']);
  });
});

describe('subtitleSplit - already split reporting (#15/#16 regression)', () => {
  const nursing = (): SubtitleCue => cue('c15', 15, ['<i>- Nursing supervisor</i> Okay']);
  const report = (): SubtitleCue => cue('c16', 16, ['<i>Please report to OR two.</i> I love you.']);

  it('reports #15/#16 as already split instead of dropping them when new hits reach 0', () => {
    const cues = [nursing(), report()];
    const first = previewBatchSplit(cues, { presets: ['italic-mixed'] });

    expect(first.alreadySplit).toHaveLength(0);
    expect(first.previews.map((item) => item.originalIndex)).toEqual([15, 16]);

    const existing: FileSplitsMap = {};
    for (const item of first.previews) {
      existing[item.cueId] = {
        cueId: item.cueId,
        parts: item.parts,
        baseLines: item.beforeLines,
        mode: 'batch-italic',
      };
    }

    const second = previewBatchSplit(cues, {
      presets: ['italic-mixed'],
      existingSplits: existing,
    });

    expect(second.previews).toHaveLength(0);
    expect(second.alreadySplit.map((item) => item.originalIndex)).toEqual([15, 16]);
    expect(second.alreadySplit[0]).toMatchObject({
      cueId: 'c15',
      parts: ['<i>- Nursing supervisor</i>', 'Okay'],
      matchedPreset: 'italic-mixed',
      mode: 'batch-italic',
    });
    expect(second.alreadySplit[1].parts).toEqual([
      '<i>Please report to OR two.</i>',
      'I love you.',
    ]);
  });

  it('does not report already split entries when their preset is not selected', () => {
    const cues = [nursing()];
    const first = previewBatchSplit(cues, { presets: ['italic-mixed'] });
    const existing: FileSplitsMap = {
      c15: {
        cueId: 'c15',
        parts: first.previews[0].parts,
        baseLines: first.previews[0].beforeLines,
        mode: 'batch-italic',
      },
    };

    const { previews, alreadySplit } = previewBatchSplit(cues, {
      presets: ['dialogue'],
      existingSplits: existing,
    });

    expect(previews).toHaveLength(0);
    expect(alreadySplit).toHaveLength(0);
  });
});

describe('subtitleSplit - apply splits', () => {
  it('expands a matching parent into same-timeline children and renumbers indices', () => {
    const cues = [
      cue('parent', 1, ['one', 'two'], '00:00:10,000 --> 00:00:12,000'),
      cue('tail', 2, ['x'], '00:00:13,000 --> 00:00:14,000'),
    ];

    const result = applySubtitleSplits(cues, {
      parent: splitSpec('parent', ['one', 'two'], ['one', 'two']),
    });

    expect(result.appliedCount).toBe(1);
    expect(result.addedCount).toBe(1);
    expect(result.staleCueIds).toEqual([]);
    expect(result.cues).toHaveLength(3);
    expect(result.cues.map((item) => item.index)).toEqual([1, 2, 3]);
    expect(result.cues.map((item) => item.cueId)).toEqual([
      'parent~s0',
      'parent~s1',
      'tail',
    ]);
    expect(result.cues[0]).toMatchObject({
      timestamp: '00:00:10,000 --> 00:00:12,000',
      lines: ['one'],
      splitGroupId: 'parent',
      splitParentCueId: 'parent',
      splitPartIndex: 0,
      splitPartCount: 2,
    });
    expect(result.cues[1]).toMatchObject({
      timestamp: '00:00:10,000 --> 00:00:12,000',
      lines: ['two'],
      splitPartIndex: 1,
    });
  });

  it('splits a part containing newlines into cue lines', () => {
    const result = applySubtitleSplits([cue('p', 1, ['A', 'B'])], {
      p: splitSpec('p', ['A', 'B\nC'], ['A', 'B']),
    });

    expect(result.cues[1].lines).toEqual(['B', 'C']);
  });

  it('marks splits stale when the parent text changed and keeps the cue', () => {
    const result = applySubtitleSplits([cue('p', 1, ['new text'])], {
      p: splitSpec('p', ['old', 'text'], ['old text'], 'manual-offset'),
    });

    expect(result.staleCueIds).toEqual(['p']);
    expect(result.appliedCount).toBe(0);
    expect(result.addedCount).toBe(0);
    expect(result.cues).toEqual([cue('p', 1, ['new text'])]);
  });

  it('keeps cues without a split plan untouched', () => {
    const cues = [cue('a', 1, ['x']), cue('b', 2, ['y'])];
    const result = applySubtitleSplits(cues, {});

    expect(result.appliedCount).toBe(0);
    expect(result.cues).toEqual(cues);
  });
});

describe('subtitleSplit - pipeline integration', () => {
  const baseCues = (): SubtitleCue[] => [
    cue('lyric', 1, ['♪ Song'], '00:00:01,000 --> 00:00:03,000'),
    cue('parent', 2, ['- Hello', '- 你好'], '00:00:04,000 --> 00:00:06,000'),
    cue('tail', 3, ['Tail'], '00:00:07,000 --> 00:00:08,000'),
  ];

  it('keeps manual override text, applies splits, then lyric reorder and renumbers serially', () => {
    const overrides: ManualOverridesMap = {
      parent: { lines: ['<i>- Hello</i> Please', 'Please'] },
    };
    const manualCues = applyManualOverrides(baseCues(), overrides);
    const parentLines = manualCues.find((item) => item.cueId === 'parent')!.lines;
    const splits: FileSplitsMap = {
      parent: splitSpec('parent', ['<i>- Hello</i>', 'Please\nPlease'], parentLines),
    };

    const splitResult = applySubtitleSplits(manualCues, splits);
    expect(splitResult.staleCueIds).toEqual([]);
    expect(splitResult.appliedCount).toBe(1);
    expect(splitResult.addedCount).toBe(1);

    // 1C 歌词后置前：手动修改仍在父条目上，拆分子条目紧随其后
    expect(manualCues.find((item) => item.cueId === 'parent')?.lines).toEqual(parentLines);
    expect(splitResult.cues.map((item) => item.cueId)).toEqual([
      'lyric',
      'parent~s0',
      'parent~s1',
      'tail',
    ]);

    const reordered = reorderSubtitleCues(splitResult.cues, '♪', 'none');
    expect(reordered.cues.map((item) => item.cueId)).toEqual([
      'parent~s0',
      'parent~s1',
      'tail',
      'lyric',
    ]);
    expect(reordered.cues[0]).toMatchObject({
      splitGroupId: 'parent',
      splitParentCueId: 'parent',
      splitPartIndex: 0,
      splitPartCount: 2,
    });

    const text = serializeSubtitleCues(reordered.cues);
    expect(text).toContain('1\n00:00:04,000 --> 00:00:06,000\n<i>- Hello</i>');
    expect(text).toContain('2\n00:00:04,000 --> 00:00:06,000\nPlease\nPlease');
    expect(text).toContain('3\n00:00:07,000 --> 00:00:08,000\nTail');
    expect(text).toContain('4\n00:00:01,000 --> 00:00:03,000\n♪ Song');

    const overlapErrors = computeQaErrors(reordered.cues).filter(
      (error) => error.kind === 'overlap',
    );
    expect(overlapErrors).toEqual([]);
  });

  it('preserves splits and serial numbering when 1C reorder is switched off', () => {
    const manualCues = applyManualOverrides(baseCues(), {
      parent: { lines: ['- Hello', '- 你好'] },
    });
    const splitResult = applySubtitleSplits(manualCues, {
      parent: splitSpec('parent', ['- Hello', '- 你好'], ['- Hello', '- 你好']),
    });

    expect(splitResult.cues.map((item) => [item.index, item.cueId])).toEqual([
      [1, 'lyric'],
      [2, 'parent~s0'],
      [3, 'parent~s1'],
      [4, 'tail'],
    ]);

    const text = serializeSubtitleCues(splitResult.cues);
    expect(text).toContain('2\n00:00:04,000 --> 00:00:06,000\n- Hello');
    expect(text).toContain('3\n00:00:04,000 --> 00:00:06,000\n- 你好');
    expect(text).toContain('4\n00:00:07,000 --> 00:00:08,000\nTail');
  });

  it('marks the split stale after the parent text changes manually and skips expansion', () => {
    const changed = applyManualOverrides(baseCues(), {
      parent: { lines: ['Changed after split'] },
    });
    const result = applySubtitleSplits(changed, {
      parent: splitSpec('parent', ['- Hello', '- 你好'], ['- Hello', '- 你好']),
    });

    expect(result.staleCueIds).toEqual(['parent']);
    expect(result.appliedCount).toBe(0);
    expect(result.addedCount).toBe(0);
    expect(result.cues.find((item) => item.cueId === 'parent')?.lines).toEqual([
      'Changed after split',
    ]);
    expect(result.cues.some((item) => item.splitGroupId === 'parent')).toBe(false);
  });
});

describe('resolveReviewBlockActions - 对照视图单块操作', () => {
  it('纯 1C.5 拆分块只提供撤销拆分，不显示恢复原文', () => {
    expect(
      resolveReviewBlockActions({ isSplit: true, hasCleanChange: false, isRestored: false }),
    ).toEqual({ canRestore: false, canUndoSplit: true });
  });

  it('1A 有改动时保留恢复原文，且不显示撤销拆分', () => {
    expect(
      resolveReviewBlockActions({ isSplit: true, hasCleanChange: true, isRestored: false }),
    ).toEqual({ canRestore: true, canUndoSplit: false });
  });

  it('已恢复原文时只提供重新应用清理', () => {
    expect(
      resolveReviewBlockActions({ isSplit: false, hasCleanChange: true, isRestored: true }),
    ).toEqual({ canRestore: true, canUndoSplit: false });
  });
});
