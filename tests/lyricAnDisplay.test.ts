import { describe, expect, it } from 'vitest';
import { LYRIC_AN_POSITIONS, type LyricAnPosition } from '@/modules/cleaner/cleanerPrefs';
import {
  formatLyricAnSummary,
  LYRIC_AN_GRID,
  lyricAnTag,
} from '@/modules/cleaner/lyricAnDisplay';

const EXPECTED_LABELS: Record<Exclude<LyricAnPosition, 'none'>, string> = {
  an7: '左上',
  an8: '上中',
  an9: '右上',
  an4: '左中',
  an5: '正中',
  an6: '右中',
  an1: '左下',
  an2: '下中',
  an3: '右下',
};

describe('lyricAnDisplay', () => {
  it('九宫格覆盖除 none 外的全部位置且顺序稳定', () => {
    const expectedValues = LYRIC_AN_POSITIONS.filter(
      (position): position is Exclude<LyricAnPosition, 'none'> => position !== 'none',
    );
    expect(LYRIC_AN_GRID.map((option) => option.value)).toEqual(expectedValues);
    expect(LYRIC_AN_GRID.map((option) => option.label)).toEqual(
      expectedValues.map((value) => EXPECTED_LABELS[value]),
    );
  });

  it('lyricAnTag 生成合法 ASS 覆盖标签', () => {
    expect(lyricAnTag('an8')).toBe('{\\an8}');
    expect(lyricAnTag('an1')).toBe('{\\an1}');
  });

  it('折叠态摘要默认显示“不添加”', () => {
    expect(formatLyricAnSummary('none')).toBe('不添加');
  });

  it('折叠态摘要包含标签与中文方位，便于单行识别', () => {
    expect(formatLyricAnSummary('an8')).toBe('{\\an8} 上中');
    expect(formatLyricAnSummary('an5')).toBe('{\\an5} 正中');
    for (const option of LYRIC_AN_GRID) {
      expect(formatLyricAnSummary(option.value)).toBe(
        `${lyricAnTag(option.value)} ${option.label}`,
      );
    }
  });

  it('每个位置都有唯一标签，避免九宫格定位歧义', () => {
    const tags = LYRIC_AN_GRID.map((option) => option.value);
    expect(new Set(tags).size).toBe(tags.length);
  });
});
