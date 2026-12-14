import type { LyricAnPosition } from './cleanerPrefs';

export interface LyricAnOption {
  value: Exclude<LyricAnPosition, 'none'>;
  label: string;
  note?: string;
}

/** 按 3×3 九宫格顺序排列，标签即写入歌词首行的 ASS 覆盖指令。 */
export const LYRIC_AN_GRID: readonly LyricAnOption[] = [
  { value: 'an7', label: '左上' },
  { value: 'an8', label: '上中' },
  { value: 'an9', label: '右上' },
  { value: 'an4', label: '左中' },
  { value: 'an5', label: '正中', note: 'SRT 默认' },
  { value: 'an6', label: '右中' },
  { value: 'an1', label: '左下' },
  { value: 'an2', label: '下中' },
  { value: 'an3', label: '右下' },
];

export function lyricAnTag(value: Exclude<LyricAnPosition, 'none'>): string {
  return `{\\${value}}`;
}

/** 折叠态单行摘要：`不添加` 或 `{\an8} 上中`。 */
export function formatLyricAnSummary(position: LyricAnPosition): string {
  if (position === 'none') return '不添加';
  const option = LYRIC_AN_GRID.find((item) => item.value === position);
  return option ? `${lyricAnTag(position)} ${option.label}` : lyricAnTag(position);
}
