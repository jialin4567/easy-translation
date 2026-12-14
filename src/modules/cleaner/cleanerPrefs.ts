import {
  CLEAN_PRESETS,
  CleanOptions,
  CleanPresetId,
  createCleanOptions,
} from './presets';

export const CLEANER_PREFS_STORAGE_KEY = 'subtitle_pipeline_cleaner_prefs_v1';
export const CLEANER_INTERJECTIONS_STORAGE_KEY = 'customInterjections';
export const CLEANER_SYMBOLS_STORAGE_KEY = 'customSymbols';

/** 歌词块首行 ASS 位置覆盖标签；none 表示不添加任何标签。 */
export type LyricAnPosition =
  | 'none'
  | 'an7'
  | 'an8'
  | 'an9'
  | 'an4'
  | 'an5'
  | 'an6'
  | 'an1'
  | 'an2'
  | 'an3';

export const LYRIC_AN_POSITIONS: readonly LyricAnPosition[] = [
  'none',
  'an7',
  'an8',
  'an9',
  'an4',
  'an5',
  'an6',
  'an1',
  'an2',
  'an3',
];

export const DEFAULT_LYRIC_AN_POSITION: LyricAnPosition = 'none';

export function isLyricAnPosition(value: unknown): value is LyricAnPosition {
  return typeof value === 'string' && LYRIC_AN_POSITIONS.includes(value as LyricAnPosition);
}

export interface CleanerPreferencesSnapshot {
  basePreset: CleanPresetId;
  options: CleanOptions;
  lyricReorderEnabled: boolean;
  lyricMarker: string;
  lyricAnPosition: LyricAnPosition;
}

const PRESET_IDS: readonly CleanPresetId[] = ['standard', 'keepLyrics', 'pureDialogue'];

const BOOLEAN_OPTION_KEYS = [
  'removeBrackets',
  'removeParentheses',
  'removeBraces',
  'removeMusicNotesBetween',
  'removeEnclosedOnlyIfAlone',
  'removeSpeakerLabels',
  'speakerOnlyIfUppercase',
  'speakerOnlyIfAlone',
  'removeAllCapsLine',
  'removeLineWithChar',
  'removeMusicNotesLine',
  'removeInterjections',
  'interjectionsOnlyIfAlone',
  'removeSymbols',
  'removeItalicTags',
  'removeLineBreaks',
  'removeEmptyBlocks',
  'splitMixedLyricLines',
] as const satisfies ReadonlyArray<keyof Omit<CleanOptions, 'customChar' | 'interjections' | 'customSymbols'>>;

function isPresetId(value: unknown): value is CleanPresetId {
  return typeof value === 'string' && PRESET_IDS.includes(value as CleanPresetId);
}

function toStringList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 从 localStorage 或导入 JSON 的任意结构安全还原清理偏好。
 * 无法识别时返回 null，调用方继续使用默认值。
 */
export function normalizeCleanerPreferences(raw: unknown): CleanerPreferencesSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Record<string, unknown>;
  const presetId = isPresetId(parsed.basePreset) ? parsed.basePreset : 'standard';
  const base = createCleanOptions(presetId);
  const rawOptions =
    parsed.options && typeof parsed.options === 'object'
      ? (parsed.options as Record<string, unknown>)
      : {};

  for (const key of BOOLEAN_OPTION_KEYS) {
    if (typeof rawOptions[key] === 'boolean') {
      base[key] = rawOptions[key] as never;
    }
  }
  if (typeof rawOptions.customChar === 'string') {
    base.customChar = rawOptions.customChar;
  }
  base.interjections = toStringList(rawOptions.interjections, base.interjections);
  base.customSymbols = toStringList(rawOptions.customSymbols, base.customSymbols);

  const lyricReorderEnabled =
    typeof parsed.lyricReorderEnabled === 'boolean'
      ? parsed.lyricReorderEnabled
      : CLEAN_PRESETS[presetId].options.removeMusicNotesBetween;

  return {
    basePreset: presetId,
    options: base,
    lyricReorderEnabled,
    lyricMarker: typeof parsed.lyricMarker === 'string' && parsed.lyricMarker ? parsed.lyricMarker : '♪',
    lyricAnPosition: isLyricAnPosition(parsed.lyricAnPosition)
      ? parsed.lyricAnPosition
      : DEFAULT_LYRIC_AN_POSITION,
  };
}

export function loadCleanerPreferences(): CleanerPreferencesSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CLEANER_PREFS_STORAGE_KEY);
    if (!raw) return null;
    return normalizeCleanerPreferences(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveCleanerPreferences(snapshot: CleanerPreferencesSnapshot): void {
  if (typeof window === 'undefined') return;
  try {
    // 单一权威源：preferences.options 同时回写旧版独立列表键，保证两份数据永不漂移。
    window.localStorage.setItem(CLEANER_PREFS_STORAGE_KEY, JSON.stringify(snapshot));
    window.localStorage.setItem(
      CLEANER_INTERJECTIONS_STORAGE_KEY,
      JSON.stringify(snapshot.options.interjections),
    );
    window.localStorage.setItem(
      CLEANER_SYMBOLS_STORAGE_KEY,
      JSON.stringify(snapshot.options.customSymbols),
    );
  } catch {
    // ignore storage quota errors
  }
}
