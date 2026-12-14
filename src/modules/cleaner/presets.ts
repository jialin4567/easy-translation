export interface CleanOptions {
  removeBrackets: boolean;
  removeParentheses: boolean;
  removeBraces: boolean;
  removeMusicNotesBetween: boolean;
  removeEnclosedOnlyIfAlone: boolean;
  removeSpeakerLabels: boolean;
  speakerOnlyIfUppercase: boolean;
  speakerOnlyIfAlone: boolean;
  removeAllCapsLine: boolean;
  removeLineWithChar: boolean;
  customChar: string;
  removeMusicNotesLine: boolean;
  removeInterjections: boolean;
  interjectionsOnlyIfAlone: boolean;
  removeSymbols: boolean;
  removeItalicTags: boolean;
  removeLineBreaks: boolean;
  removeEmptyBlocks: boolean;
  splitMixedLyricLines: boolean;
  interjections: string[];
  customSymbols: string[];
}

export type CleanPresetId = 'standard' | 'keepLyrics' | 'pureDialogue';

export interface CleanPreset {
  id: CleanPresetId;
  label: string;
  description: string;
  options: Omit<CleanOptions, 'interjections' | 'customSymbols'>;
}

export const DEFAULT_INTERJECTIONS: readonly string[] = [
  'Ah',
  'Ahem',
  'Ahh',
  'Ahhh',
  'Ahhhh',
  'Eh',
  'Ehh',
  'Ehhh',
  'Erm',
  'Gah',
  'Hm',
  'Hmm',
  'Hmmm',
  'Huh',
  'Mm',
  'Mmm',
  'Mmmm',
  'Oh',
  'Ohh',
  'Ohhh',
  'Ow',
  'Oww',
  'Owww',
  'Phew',
  'Ugh',
  'Ughh',
  'Uh',
  'Uhh',
  'Uhhh',
  'Whew',
];

export const DEFAULT_SYMBOLS: readonly string[] = ['...', '--', '~', '※'];

export const STANDARD_CLEAN_FLAGS: Omit<CleanOptions, 'interjections' | 'customSymbols'> = {
  removeBrackets: true,
  removeParentheses: true,
  removeBraces: true,
  removeMusicNotesBetween: false,
  removeEnclosedOnlyIfAlone: false,
  removeSpeakerLabels: true,
  speakerOnlyIfUppercase: true,
  speakerOnlyIfAlone: false,
  removeAllCapsLine: false,
  removeLineWithChar: false,
  customChar: '♪',
  removeMusicNotesLine: false,
  removeInterjections: false,
  interjectionsOnlyIfAlone: true,
  removeSymbols: false,
  removeItalicTags: false,
  removeLineBreaks: false,
  removeEmptyBlocks: true,
  splitMixedLyricLines: true,
};

export const DEFAULT_CLEAN_OPTIONS: CleanOptions = {
  ...STANDARD_CLEAN_FLAGS,
  interjections: [...DEFAULT_INTERJECTIONS],
  customSymbols: [...DEFAULT_SYMBOLS],
};

export const CLEAN_PRESETS: Record<CleanPresetId, CleanPreset> = {
  standard: {
    id: 'standard',
    label: '标准去听障（默认）',
    description: '删除 [...] / (...) / {...}（保留 ASS 标签）、大写说话人前缀、空字幕块，并拆分粘连的对白/歌词混排块。',
    options: { ...STANDARD_CLEAN_FLAGS },
  },
  keepLyrics: {
    id: 'keepLyrics',
    label: '仅去杂项保留歌词',
    description: '仅清理括号音效、说话人与 <i> 标签，保留音乐符号与歌词行。',
    options: {
      ...STANDARD_CLEAN_FLAGS,
      removeItalicTags: true,
      removeMusicNotesBetween: false,
      removeLineWithChar: false,
      removeMusicNotesLine: false,
      removeAllCapsLine: false,
      removeInterjections: false,
      splitMixedLyricLines: true,
    },
  },
  pureDialogue: {
    id: 'pureDialogue',
    label: '极致纯对白',
    description: '在标准模式基础上，额外删除所有含 ♪ 的行、全大写行与常见感叹词。',
    options: {
      ...STANDARD_CLEAN_FLAGS,
      removeLineWithChar: true,
      customChar: '♪',
      removeMusicNotesLine: true,
      removeAllCapsLine: true,
      removeInterjections: true,
      interjectionsOnlyIfAlone: true,
    },
  },
};

export function createCleanOptions(
  presetId: CleanPresetId = 'standard',
  overrides?: Partial<CleanOptions>,
): CleanOptions {
  const preset = CLEAN_PRESETS[presetId];
  return {
    ...preset.options,
    interjections: [...DEFAULT_INTERJECTIONS],
    customSymbols: [...DEFAULT_SYMBOLS],
    ...overrides,
  };
}
