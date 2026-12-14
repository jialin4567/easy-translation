import { describe, expect, it } from 'vitest';
import { applyAiReviewOverrides } from '@/modules/cleaner/aiReviewProtocol';
import { SubtitleCue } from '@/modules/cleaner/cleanEngine';
import { reorderSubtitleCues } from '@/modules/cleaner/lyricReorderEngine';
import {
  applyManualOverrides,
  applySplitPartOverrides,
  buildManualOverride,
  countAppliedManualOverrides,
  isSplitPartOverrideKey,
  isValidSrtTime,
  isValidTimestampRange,
  joinTimestampRange,
  listAppliedManualOverrideIds,
  normalizeCueLines,
  pruneSplitPartOverrides,
  removeManualOverride,
  sameLines,
  sameManualOverride,
  splitTimestampRange,
  stripManualOverrideLines,
  validateManualOverride,
} from '@/modules/cleaner/manualOverrides';

function cue(cueId: string, index: number, timestamp: string, lines: string[]): SubtitleCue {
  return { cueId, index, timestamp, lines };
}

const CUES: SubtitleCue[] = [
  cue('a', 1, '00:00:01,000 --> 00:00:02,500', ['First line']),
  cue('b', 2, '00:00:03,000 --> 00:00:04,500', ['Second line']),
  cue('c', 3, '00:00:05,000 --> 00:00:06,500', ['♪ lyric ♪']),
];

describe('manualOverrides - timestamp validation', () => {
  it('requires strict HH:MM:SS,mmm values', () => {
    expect(isValidSrtTime('00:00:01,000')).toBe(true);
    expect(isValidSrtTime(' 01:02:03,004 ')).toBe(true);
    expect(isValidSrtTime('00:00:01.000')).toBe(false);
    expect(isValidSrtTime('0:00:01,000')).toBe(false);
    expect(isValidSrtTime('00:61:01,000')).toBe(false);
    expect(isValidSrtTime('00:00:01,00')).toBe(false);
    expect(isValidSrtTime('')).toBe(false);
  });

  it('requires the end time to be strictly after the start time', () => {
    expect(isValidTimestampRange('00:00:01,000', '00:00:02,000')).toBe(true);
    expect(isValidTimestampRange('00:00:02,000', '00:00:02,000')).toBe(false);
    expect(isValidTimestampRange('00:00:03,000', '00:00:02,000')).toBe(false);
    expect(isValidTimestampRange('bad', '00:00:02,000')).toBe(false);
  });

  it('splits and joins timestamp ranges losslessly', () => {
    const range = splitTimestampRange('00:00:07,250 --> 00:00:09,500');
    expect(range).toEqual({ start: '00:00:07,250', end: '00:00:09,500' });
    expect(joinTimestampRange(range!.start, range!.end)).toBe('00:00:07,250 --> 00:00:09,500');
    expect(splitTimestampRange('00:00:01,000')).toBeNull();
  });

  it('loosely parses dot millis / single-digit hours and normalizes to strict SRT', () => {
    expect(splitTimestampRange('00:00:01.000 --> 00:00:04.000')).toEqual({
      start: '00:00:01,000',
      end: '00:00:04,000',
    });
    expect(splitTimestampRange('1:02:03.4 --> 1:02:04.05')).toEqual({
      start: '01:02:03,400',
      end: '01:02:04,050',
    });
    // 1 位毫秒补足到 3 位，保证后续严格校验与保存可通过
    const loose = splitTimestampRange('0:00:01.5 --> 0:00:02.25');
    expect(loose).not.toBeNull();
    expect(isValidTimestampRange(loose!.start, loose!.end)).toBe(true);
  });

  it('normalizes and compares text lines', () => {
    expect(normalizeCueLines(['  a  ', '', 'b'])).toEqual(['a', 'b']);
    expect(sameLines(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameLines(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('manualOverrides - override validation', () => {
  it('rejects empty text, malformed timestamps and inverted ranges', () => {
    expect(validateManualOverride({ lines: ['  ', ''] })).toBe('字幕文本不能为空');
    expect(validateManualOverride({ timestamp: '00:00:01.000 --> 00:00:02,000' })).toBe(
      '时间格式应为 HH:MM:SS,mmm',
    );
    expect(validateManualOverride({ timestamp: '00:00:02,000 --> 00:00:02,000' })).toBe(
      '结束时间必须晚于开始时间',
    );
    expect(validateManualOverride({ lines: ['ok'] })).toBeNull();
    expect(
      validateManualOverride({ timestamp: '00:00:01,000 --> 00:00:02,000' }),
    ).toBeNull();
  });
});

describe('manualOverrides - applying overrides', () => {
  it('applies text and timestamp edits in place and keeps cueId / index / order', () => {
    const applied = applyManualOverrides(CUES, {
      b: { lines: ['Edited second line'], timestamp: '00:00:03,100 --> 00:00:04,400' },
    });

    expect(applied.map((item) => item.cueId)).toEqual(['a', 'b', 'c']);
    expect(applied.map((item) => item.index)).toEqual([1, 2, 3]);
    expect(applied[1].lines).toEqual(['Edited second line']);
    expect(applied[1].timestamp).toBe('00:00:03,100 --> 00:00:04,400');
    expect(applied[0]).toMatchObject({ lines: ['First line'], timestamp: CUES[0].timestamp });
    // 原数组不得被修改
    expect(CUES[1].lines).toEqual(['Second line']);
  });

  it('ignores overrides for unknown cueIds and invalid payloads', () => {
    const applied = applyManualOverrides(CUES, {
      missing: { lines: ['x'] },
      a: { lines: ['   '] },
      c: { timestamp: 'broken' },
    });
    expect(applied[0].lines).toEqual(['First line']);
    expect(applied[2].timestamp).toBe(CUES[2].timestamp);
  });

  it('counts only overrides that actually change the cue', () => {
    expect(countAppliedManualOverrides(CUES, {})).toBe(0);
    expect(
      countAppliedManualOverrides(CUES, {
        a: { lines: ['First line'] },
        b: { lines: ['Second line'] },
      }),
    ).toBe(0);
    expect(
      countAppliedManualOverrides(CUES, {
        a: { lines: ['Changed'] },
        b: { timestamp: '00:00:03,000 --> 00:00:04,500' },
        c: { timestamp: '00:00:05,000 --> 00:00:07,000' },
      }),
    ).toBe(2);
  });

  it('builds a minimal override and returns null when nothing changed', () => {
    const base = CUES[0];
    expect(buildManualOverride(base, { lines: base.lines, timestamp: base.timestamp })).toBeNull();
    expect(
      buildManualOverride(base, { lines: ['  Changed  ', ''], timestamp: base.timestamp }),
    ).toEqual({ lines: ['Changed'] });
    expect(
      buildManualOverride(base, {
        lines: base.lines,
        timestamp: '00:00:01,000 --> 00:00:03,000',
      }),
    ).toEqual({ timestamp: '00:00:01,000 --> 00:00:03,000' });
  });

  it('does not create a timestamp override for semantically identical loose source formats', () => {
    const dotBase = cue('dot', 1, '00:00:01.000 --> 00:00:02.500', ['Hi']);
    const parts = splitTimestampRange(dotBase.timestamp);
    expect(parts).not.toBeNull();
    expect(
      buildManualOverride(dotBase, {
        lines: ['Changed'],
        timestamp: joinTimestampRange(parts!.start, parts!.end),
      }),
    ).toEqual({ lines: ['Changed'] });
  });

  it('removes overrides without mutating the input map', () => {
    const overrides = { a: { lines: ['x'] }, b: { lines: ['y'] } };
    const next = removeManualOverride(overrides, 'a');
    expect(next).toEqual({ b: { lines: ['y'] } });
    expect(overrides).toHaveProperty('a');
    expect(removeManualOverride(overrides, 'nope')).toEqual(overrides);
  });

  it('lists only cue ids whose override actually changes the cue', () => {
    const ids = listAppliedManualOverrideIds(CUES, {
      a: { lines: ['First line'] }, // 与基准一致，不计入
      b: { lines: ['Changed b'] },
      c: { timestamp: '00:00:05,000 --> 00:00:06,500' }, // 与基准一致，不计入
    });
    expect([...ids]).toEqual(['b']);
  });

  it('strips stale manual text on AI-hit cues but preserves timestamps', () => {
    const overrides = {
      a: { lines: ['Manual a'], timestamp: '00:00:01,200 --> 00:00:02,500' },
      b: { lines: ['Manual b'] },
      c: { timestamp: '00:00:05,000 --> 00:00:06,800' },
    };

    const next = stripManualOverrideLines(overrides, ['a', 'b', 'missing']);
    expect(next).toEqual({
      a: { timestamp: '00:00:01,200 --> 00:00:02,500' },
      c: { timestamp: '00:00:05,000 --> 00:00:06,800' },
    });
    // 输入不被修改；无命中时原样返回同一引用
    expect(overrides.a.lines).toEqual(['Manual a']);
    expect(stripManualOverrideLines(overrides, ['missing'])).toBe(overrides);
  });

  it('compares overrides structurally', () => {
    expect(sameManualOverride(undefined, undefined)).toBe(true);
    expect(sameManualOverride({ lines: ['a'] }, { lines: ['a'] })).toBe(true);
    expect(sameManualOverride({ lines: ['a'] }, { lines: ['b'] })).toBe(false);
    expect(sameManualOverride({ lines: ['a'] }, { lines: ['a'], timestamp: 'x' })).toBe(false);
  });
});

describe('manualOverrides - split part overrides', () => {
  const splitChildren: SubtitleCue[] = [
    {
      ...cue('15~s0', 1, '00:00:01,000 --> 00:00:02,500', ['<i>- Nursing supervisor</i>']),
      splitGroupId: '15',
      splitParentCueId: '15',
      splitPartIndex: 0,
      splitPartCount: 2,
    },
    {
      ...cue('15~s1', 2, '00:00:01,000 --> 00:00:02,500', ['Okay']),
      splitGroupId: '15',
      splitParentCueId: '15',
      splitPartIndex: 1,
      splitPartCount: 2,
    },
    cue('16', 3, '00:00:03,000 --> 00:00:04,500', ['Plain parent']),
  ];

  it('recognizes split part override keys', () => {
    expect(isSplitPartOverrideKey('15~s0')).toBe(true);
    expect(isSplitPartOverrideKey('15~s12')).toBe(true);
    expect(isSplitPartOverrideKey('15')).toBe(false);
    expect(isSplitPartOverrideKey('15~s')).toBe(false);
    expect(isSplitPartOverrideKey('15~x0')).toBe(false);
  });

  it('applies overrides only to split children and leaves parents untouched', () => {
    const applied = applySplitPartOverrides(splitChildren, {
      '15~s0': { lines: ['- Nursing supervisor'] },
      '15~s1': { lines: ['Okay'] },
      16: { lines: ['Parent override should be ignored'] },
    });

    expect(applied[0].lines).toEqual(['- Nursing supervisor']);
    expect(applied[1].lines).toEqual(['Okay']);
    expect(applied[2].lines).toEqual(['Plain parent']);
    // 保留拆分元数据
    expect(applied[0]).toMatchObject({
      splitGroupId: '15',
      splitPartIndex: 0,
      splitPartCount: 2,
    });
    // 原数组不被修改
    expect(splitChildren[0].lines).toEqual(['<i>- Nursing supervisor</i>']);
  });

  it('prunes only the targeted parent keys and is immutable', () => {
    const overrides = {
      '15~s0': { lines: ['A'] },
      '15~s1': { lines: ['B'] },
      '16~s0': { lines: ['C'] },
      15: { lines: ['parent'] },
      17: { lines: ['other'] },
    };

    const next = pruneSplitPartOverrides(overrides, ['15']);
    expect(Object.keys(next).sort()).toEqual(['15', '16~s0', '17']);
    expect(overrides).toHaveProperty('15~s0');
    expect(pruneSplitPartOverrides(overrides, ['missing'])).toBe(overrides);
    expect(pruneSplitPartOverrides(overrides, [])).toBe(overrides);
  });

  it('escapes regex metacharacters in parent cue ids', () => {
    const overrides = {
      'parent(x)~s0': { lines: ['A'] },
      'parent(x)~s1': { lines: ['B'] },
      'parentx~s0': { lines: ['C'] },
    };
    expect(Object.keys(pruneSplitPartOverrides(overrides, ['parent(x)']))).toEqual([
      'parentx~s0',
    ]);
  });
});

describe('manualOverrides - layer ordering', () => {
  it('keeps manual edits after AI review and before 1C lyric reorder', () => {
    const aiApplied = applyAiReviewOverrides(CUES, {
      a: 'AI fixed first line',
      b: 'AI fixed second line',
    });
    const manualApplied = applyManualOverrides(aiApplied, {
      a: { lines: ['Manual wins'] },
    });
    expect(manualApplied[0].lines).toEqual(['Manual wins']);
    expect(manualApplied[1].lines).toEqual(['AI fixed second line']);

    const reordered = reorderSubtitleCues(manualApplied, '♪');
    expect(reordered.cues.map((item) => item.cueId)).toEqual(['a', 'b', 'c']);
    expect(reordered.cues[0].lines).toEqual(['Manual wins']);

    // 清除 AI 层不影响手动层
    const aiCleared = applyAiReviewOverrides(reordered.cues, {});
    expect(applyManualOverrides(aiCleared, { a: { lines: ['Manual wins'] } })[0].lines).toEqual([
      'Manual wins',
    ]);
  });

  it('lets a fresh AI override win over stale manual text on the same cue', () => {
    const staleManual = { a: { lines: ['Manual old text'] } };
    const stripped = stripManualOverrideLines(staleManual, ['a']);
    const aiApplied = applyAiReviewOverrides(CUES, { a: 'AI reviewed text' });
    const composed = applyManualOverrides(aiApplied, stripped);
    expect(composed[0].lines).toEqual(['AI reviewed text']);
    // 保留时间戳类的旧手改不受影响
    expect(
      applyManualOverrides(aiApplied, stripManualOverrideLines(
        { a: { lines: ['older'], timestamp: '00:00:01,100 --> 00:00:02,400' } },
        ['a'],
      ))[0],
    ).toMatchObject({
      lines: ['AI reviewed text'],
      timestamp: '00:00:01,100 --> 00:00:02,400',
    });
  });

  it('keeps overrides keyed by cueId when display order changes', () => {
    const reordered = reorderSubtitleCues(
      [CUES[2], CUES[0], CUES[1]],
      '♪',
    );
    // 歌词块被移到末尾，前两条顺序在展示上改变，但 cueId 不变
    expect(reordered.cues.map((item) => item.cueId)).toEqual(['a', 'b', 'c']);
    const applied = applyManualOverrides(reordered.cues, { b: { lines: ['Edited b'] } });
    expect(applied.map((item) => item.cueId)).toEqual(['a', 'b', 'c']);
    expect(applied[1].lines).toEqual(['Edited b']);
  });
});
