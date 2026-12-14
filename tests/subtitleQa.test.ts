import { describe, expect, it } from 'vitest';
import { SubtitleCue } from '@/modules/cleaner/cleanEngine';
import {
  buildQaErrorCsv,
  buildQaErrorTxt,
  computeQaErrors,
  countInvolvedCues,
  countQaCharacters,
  countQaErrorsByKind,
  DEFAULT_QA_THRESHOLDS,
  escapeCsvCell,
  normalizeQaThresholds,
  parseSrtTimestamp,
  QA_KIND_META,
  splitTimestampParts,
} from '@/modules/cleaner/subtitleQa';

function cue(cueId: string, index: number, timestamp: string, lines: string[]): SubtitleCue {
  return { cueId, index, timestamp, lines };
}

describe('subtitleQa - timestamp parsing', () => {
  it('parses valid SRT ranges, including dot separators and 1-3 digit millis', () => {
    expect(parseSrtTimestamp('00:00:01,500 --> 00:00:03,250')).toEqual({
      startMs: 1500,
      endMs: 3250,
    });
    expect(parseSrtTimestamp('01:02:03.4 --> 01:02:04.05')).toEqual({
      startMs: 3_723_400,
      endMs: 3_724_050,
    });
    expect(parseSrtTimestamp(' 00:00:01,000-->00:00:02,000 ')).not.toBeNull();
  });

  it('returns null for malformed or out-of-range timestamps', () => {
    expect(parseSrtTimestamp('not a timestamp')).toBeNull();
    expect(parseSrtTimestamp('00:61:00,000 --> 00:62:00,000')).toBeNull();
    expect(parseSrtTimestamp('00:00:01,000 --> 00:00:02,000 --> 00:00:03,000')).toBeNull();
  });

  it('splits display / hide parts for the error table', () => {
    expect(splitTimestampParts('00:00:01,000 --> 00:00:02,000')).toEqual({
      show: '00:00:01,000',
      hide: '00:00:02,000',
    });
    expect(splitTimestampParts('broken')).toEqual({ show: 'broken', hide: '' });
  });
});

describe('subtitleQa - character counting', () => {
  it('strips html/ass tags and whitespace before counting', () => {
    expect(countQaCharacters('<i>Hello</i> world')).toBe(10);
    expect(countQaCharacters('{\\an8}你 好\n世界')).toBe(4);
  });
});

describe('subtitleQa - error detection', () => {
  it('detects every supported kind with readable details', () => {
    const cues = [
      // 行数过多
      cue('lines', 1, '00:00:00,000 --> 00:00:02,000', ['a', 'b', 'c']),
      // 过长
      cue('long', 2, '00:00:10,000 --> 00:00:18,000', ['Hi']),
      // 过短
      cue('short', 3, '00:00:20,000 --> 00:00:20,500', ['Hi']),
      // 阅读速度过快（90 字符 / 3 秒 = 30 cps）
      cue('fast', 4, '00:00:30,000 --> 00:00:33,000', ['x'.repeat(90)]),
      // 单行过长（50 字符，但时长足够，避免触发阅读速度）
      cue('wide', 5, '00:00:40,000 --> 00:00:50,000', ['y'.repeat(50)]),
      // 与上一条重叠
      cue('overlap', 6, '00:00:49,000 --> 00:00:52,000', ['Hi']),
      // 与上一条间隔过短
      cue('gap', 7, '00:00:52,010 --> 00:00:55,000', ['Hi']),
    ];

    const errors = computeQaErrors(cues);
    const kinds = errors.map((error) => `${error.cueId}:${error.kind}`);

    expect(kinds).toContain('lines:tooManyLines');
    expect(kinds).toContain('long:tooLong');
    expect(kinds).toContain('short:tooShort');
    expect(kinds).toContain('fast:readingSpeed');
    expect(kinds).toContain('wide:lineTooLong');
    expect(kinds).toContain('overlap:overlap');
    expect(kinds).toContain('gap:gapTooShort');

    // id 必须是稳定复合键，便于虚拟列表保持选中态
    for (const error of errors) {
      expect(error.id).toBe(`${error.cueId}:${error.kind}`);
      expect(error.detail.length).toBeGreaterThan(0);
    }

    const overlap = errors.find((error) => error.kind === 'overlap');
    expect(overlap?.detail).toContain('1000ms');
  });

  it('counts 42 chars / 1.6s as reading speed and respects custom thresholds', () => {
    const cues = [cue('a', 1, '00:00:00,000 --> 00:00:01,600', ['z'.repeat(42)])];
    const strict = computeQaErrors(cues);
    expect(strict.some((error) => error.kind === 'readingSpeed')).toBe(true);

    const relaxed = computeQaErrors(cues, { ...DEFAULT_QA_THRESHOLDS, maxCps: 60 });
    expect(relaxed.some((error) => error.kind === 'readingSpeed')).toBe(false);
  });

  it('treats exact thresholds as passing (line count, line width, cps, gap)', () => {
    const atLimits = computeQaErrors([
      // 2 行 × 42 字符 = 84 字符 / 3.36 秒 = 25 cps，恰好在阈值上
      cue('limits', 1, '00:00:00,000 --> 00:00:03,360', ['x'.repeat(42), 'y'.repeat(42)]),
      // 与上一条的间隔恰好 24ms
      cue('gap', 2, '00:00:03,384 --> 00:00:04,384', ['Hi']),
    ]);
    expect(atLimits).toEqual([]);
  });

  it('keeps overlap and gapTooShort mutually exclusive at the boundary', () => {
    const base = cue('a', 1, '00:00:00,000 --> 00:00:01,000', ['Hi']);
    const gap = (start: string) =>
      computeQaErrors([base, cue('b', 2, `${start} --> 00:00:02,500`, ['Hi'])])
        .filter((error) => error.kind === 'overlap' || error.kind === 'gapTooShort')
        .map((error) => error.kind);

    expect(gap('00:00:01,000')).toEqual(['gapTooShort']); // gap = 0
    expect(gap('00:00:01,023')).toEqual(['gapTooShort']); // gap = 23 < 24
    expect(gap('00:00:01,024')).toEqual([]); // gap = 24 恰好达标
    expect(gap('00:00:00,999')).toEqual(['overlap']); // 重叠时不再报间隔
  });

  it('skips time-based checks for invalid timestamps but keeps line-based ones', () => {
    const errors = computeQaErrors([
      cue('bad', 1, '00:00:00,000 --> 00:00:00,000', ['a', 'b', 'c']),
    ]);
    expect(errors.map((error) => error.kind)).toEqual(['tooManyLines']);
  });

  it('checks overlap / gap on the time axis so reordered lyric blocks never false-alarm', () => {
    // 模拟 1C 歌词后置：歌词块 startMs 远早于末尾对白，但被移到数组末尾
    const cues = [
      cue('d1', 1, '00:00:10,000 --> 00:00:12,000', ['Dialogue one']),
      cue('d2', 2, '00:00:13,000 --> 00:00:15,000', ['Dialogue two']),
      cue('lyric', 3, '00:00:05,000 --> 00:00:08,000', ['♪ singing ♪']),
    ];
    const timeline = computeQaErrors(cues).filter(
      (error) => error.kind === 'overlap' || error.kind === 'gapTooShort',
    );
    expect(timeline).toEqual([]);

    // 真正的时间轴重叠仍能在排序后命中后开始的那一条
    const realOverlap = computeQaErrors([
      cue('early', 1, '00:00:05,000 --> 00:00:08,000', ['♪ lyric ♪']),
      cue('late', 2, '00:00:07,000 --> 00:00:09,000', ['Dialogue']),
    ]).filter((error) => error.kind === 'overlap');
    expect(realOverlap.map((error) => error.cueId)).toEqual(['late']);
  });

  it('resets the previous end at invalid timestamps instead of spanning across them', () => {
    const errors = computeQaErrors([
      cue('before', 1, '00:00:00,000 --> 00:00:05,000', ['Hi']),
      cue('broken', 2, '00:00:06,000 --> 00:00:06,000', ['Hi']),
      cue('after', 3, '00:00:01,000 --> 00:00:02,000', ['Hi']),
    ]);
    expect(errors.filter((error) => error.kind === 'overlap')).toEqual([]);
  });

  it('aggregates counts by kind and de-duplicates involved cues', () => {
    const cues = [
      cue('a', 1, '00:00:00,000 --> 00:00:00,500', ['a', 'b', 'c']),
      cue('b', 2, '00:00:01,000 --> 00:00:01,200', ['Hi']),
    ];
    const errors = computeQaErrors(cues);
    const counts = countQaErrorsByKind(errors);

    expect(counts.all).toBe(errors.length);
    expect(counts.tooManyLines).toBe(1);
    expect(counts.gapTooShort).toBe(0);
    expect(countInvolvedCues(errors)).toBe(2);
    expect(countInvolvedCues([])).toBe(0);
  });

  it('exposes 8 filter cards including the aggregate one', () => {
    expect(QA_KIND_META).toHaveLength(8);
    expect(QA_KIND_META[0].key).toBe('all');
    expect(QA_KIND_META.map((meta) => meta.key)).toContain('gapTooShort');
  });
});

describe('subtitleQa - split group overlap exemption', () => {
  const splitCue = (
    cueId: string,
    index: number,
    splitGroupId: string | undefined,
    timestamp = '00:00:01,000 --> 00:00:03,000',
  ): SubtitleCue => ({ cueId, index, timestamp, lines: ['Hi'], splitGroupId });

  it('exempts same-timeline siblings sharing a non-empty splitGroupId', () => {
    const errors = computeQaErrors([
      splitCue('p~s0', 1, 'p'),
      splitCue('p~s1', 2, 'p'),
      splitCue('p~s2', 3, 'p'),
    ]);

    expect(errors.filter((error) => error.kind === 'overlap')).toEqual([]);
    expect(errors.filter((error) => error.kind === 'gapTooShort')).toEqual([]);
  });

  it('still reports overlap across different split groups', () => {
    const errors = computeQaErrors([
      splitCue('a~s0', 1, 'a'),
      splitCue('b~s0', 2, 'b'),
    ]);

    expect(errors.filter((error) => error.kind === 'overlap').map((error) => error.cueId)).toEqual([
      'b~s0',
    ]);
  });

  it('still reports overlap for unsplit cues or empty splitGroupId', () => {
    const plain = computeQaErrors([
      splitCue('one', 1, undefined),
      splitCue('two', 2, undefined),
    ]);
    expect(plain.filter((error) => error.kind === 'overlap').map((error) => error.cueId)).toEqual([
      'two',
    ]);

    const emptyGroup = computeQaErrors([splitCue('one', 1, ''), splitCue('two', 2, '')]);
    expect(
      emptyGroup.filter((error) => error.kind === 'overlap').map((error) => error.cueId),
    ).toEqual(['two']);
  });
});

describe('subtitleQa - threshold normalization', () => {
  it('falls back to defaults for malformed input and clamps negatives', () => {
    expect(normalizeQaThresholds(null)).toEqual(DEFAULT_QA_THRESHOLDS);
    expect(normalizeQaThresholds({ maxLines: 'x', maxCps: Number.NaN })).toEqual(
      DEFAULT_QA_THRESHOLDS,
    );

    const clamped = normalizeQaThresholds({
      maxLines: 0,
      maxCps: -5,
      minDurationMs: -100,
      maxDurationMs: 0,
      maxLineChars: 3.6,
      minGapMs: -1,
    });
    expect(clamped).toEqual({
      maxLines: 1,
      maxCps: 1,
      minDurationMs: 0,
      maxDurationMs: 1,
      maxLineChars: 4,
      minGapMs: 0,
    });
  });
});

describe('subtitleQa - export formats', () => {
  const errors = computeQaErrors([
    cue('a', 3, '00:00:00,000 --> 00:00:00,400', ['Hello, "world"']),
  ]);

  it('escapes csv cells and prepends a UTF-8 BOM with CRLF rows', () => {
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');

    const csv = buildQaErrorCsv(errors);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('错误类型');
    expect(csv).toContain('过短');
    expect(csv).toContain('"Hello, ""world"""');
  });

  it('neutralizes spreadsheet formula injection while keeping the original text', () => {
    expect(escapeCsvCell('=CMD|calc')).toBe("'=CMD|calc");
    expect(escapeCsvCell('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(escapeCsvCell('@import')).toBe("'@import");
    expect(escapeCsvCell('- Hello')).toBe("'- Hello");
    expect(escapeCsvCell('  =1+1')).toBe("'  =1+1");
    // 含逗号时先加单引号再做引号转义
    expect(escapeCsvCell('- Hello, world')).toBe('"\'- Hello, world"');
    expect(escapeCsvCell('normal - dash')).toBe('normal - dash');

    const csv = buildQaErrorCsv(
      computeQaErrors([cue('formula', 1, '00:00:00,000 --> 00:00:00,400', ['=CMD|calc'])]),
    );
    expect(csv).toContain("'=CMD|calc");
  });

  it('builds a readable txt report with file name and details', () => {
    const txt = buildQaErrorTxt(errors, 'demo.srt');
    expect(txt).toContain('文件：demo.srt');
    expect(txt).toContain(`共 ${errors.length} 个错误`);
    expect(txt).toContain('#3 [过短]');
    expect(txt).toContain('详情：');
    expect(txt).toContain('文本：Hello, "world"');
    expect(txt.endsWith('\n')).toBe(true);
  });
});
