import { stripUtf8Bom } from '@/lib/encoding';
import { defaultIdGenerator, IdGenerator, SubtitleCue } from './cleanEngine';
import { DEFAULT_LYRIC_AN_POSITION, LyricAnPosition } from './cleanerPrefs';

export interface LyricReorderResult {
  cues: SubtitleCue[];
  text: string;
  total: number;
  normalCount: number;
  lyricCount: number;
  changedCount: number;
}

const OVERRIDE_BLOCK_RE = /\{\\[^{}\r\n]*\}/g;
/** 只匹配 1-9，`\an10` 等非标准双位数不能被截断成 `\an1`。 */
const AN_TAG_RE = /\\an[1-9](?!\d)/;
const AN_TAG_GLOBAL_RE = /\\an[1-9](?!\d)/g;
const LEADING_WHITESPACE_RE = /^(\s*)/;

/** 扫描整行所有合法 ASS 覆盖块，剥离旧 \an 标签并清除因此变空的 `{}`。 */
function stripAnTagsFromOverrideBlocks(line: string): string {
  return line.replace(OVERRIDE_BLOCK_RE, (block) => {
    const content = block.slice(1, -1);
    if (!AN_TAG_RE.test(content)) return block;
    const stripped = content.replace(AN_TAG_GLOBAL_RE, '').trim();
    return stripped ? `{${stripped}}` : '';
  });
}

/**
 * 在歌词块首行（若为空则首个非空行）写入 ASS 位置覆盖标签。
 * - 已存在的 \an1-\an9 会被移除后替换，避免 {\an8}{\an8} 重复叠加；
 * - 同一行内其他 ASS 覆盖标签（如 {\i1}）保留并与新标签合并；
 * - none 原样返回，调用方需自行保证无标签路径字节不变。
 */
export function applyLyricAnPositionToLines(
  lines: readonly string[],
  anPosition: LyricAnPosition,
): string[] {
  if (anPosition === 'none') return [...lines];

  const targetIndex = lines.findIndex((line) => line.trim() !== '');
  if (targetIndex === -1) return [...lines];

  const copies = [...lines];
  const line = copies[targetIndex];
  const lead = line.match(LEADING_WHITESPACE_RE)?.[1] ?? '';
  const body = stripAnTagsFromOverrideBlocks(line.slice(lead.length));

  // 新位置标签统一注入行首（含 <i>{\an8}... 这类标签位于行内的情况），
  // 先清除全行旧 \an 再注入，绝不叠加重复标签。
  copies[targetIndex] = `${lead}{\\${anPosition}}${body}`;
  return copies;
}

/**
 * 对结构化字幕块执行歌词后置重排：
 * - 透传每条字幕原本的不可变 cueId，不做重新推导；
 * - 保持普通块与歌词块各自的原有相对顺序；
 * - 按新顺序从 1 开始重新编号，并统计变更条数。
 */
export function reorderSubtitleCues(
  cues: readonly SubtitleCue[],
  marker = '♪',
  anPosition: LyricAnPosition = DEFAULT_LYRIC_AN_POSITION,
): LyricReorderResult {
  const effectiveMarker = marker || '♪';

  const normalEntries: Array<{ cue: SubtitleCue; originalPos: number }> = [];
  const lyricEntries: Array<{ cue: SubtitleCue; originalPos: number }> = [];

  cues.forEach((cue, originalPos) => {
    const fullText = cue.lines.join('\n');
    if (fullText.includes(effectiveMarker)) {
      lyricEntries.push({ cue, originalPos });
    } else {
      normalEntries.push({ cue, originalPos });
    }
  });

  const combined = [
    ...normalEntries.map((entry) => ({ ...entry, isLyric: false })),
    ...lyricEntries.map((entry) => ({ ...entry, isLyric: true })),
  ];

  let changedCount = 0;
  const reorderedCues: SubtitleCue[] = combined.map((entry, newPos) => {
    if (entry.originalPos !== newPos) {
      changedCount++;
    }
    return {
      ...entry.cue,
      cueId: entry.cue.cueId,
      index: newPos + 1,
      timestamp: entry.cue.timestamp,
      lines: entry.isLyric
        ? applyLyricAnPositionToLines(entry.cue.lines, anPosition)
        : [...entry.cue.lines],
    };
  });

  const out = reorderedCues
    .map((b) => `${b.index}\n${b.timestamp}\n${b.lines.join('\n')}`)
    .join('\n\n');

  return {
    cues: reorderedCues,
    text: reorderedCues.length > 0 ? `${out}\n` : '',
    total: reorderedCues.length,
    normalCount: normalEntries.length,
    lyricCount: lyricEntries.length,
    changedCount,
  };
}

/**
 * 直接处理原始 SRT 文本，与原脚本 2（音乐符号字幕工具）行为保持逐行一致。
 */
export function reorderSrtText(
  raw: string,
  marker = '♪',
  idGenerator: IdGenerator = defaultIdGenerator,
): LyricReorderResult {
  const text = stripUtf8Bom(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const rawBlocks = text
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  const parsedCues: SubtitleCue[] = rawBlocks.map((block, idx) => {
    const lines = block.split('\n');
    if (lines.length < 2) {
      return {
        cueId: idGenerator(),
        index: idx + 1,
        timestamp: lines[0] || '',
        lines: lines.slice(1),
      };
    }

    return {
      cueId: idGenerator(),
      index: idx + 1,
      timestamp: lines[1],
      lines: lines.slice(2),
    };
  });

  return reorderSubtitleCues(parsedCues, marker);
}
