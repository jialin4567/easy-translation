import { SubtitleCue } from './cleanEngine';

/**
 * 手动修改覆盖层（独立于 AI 审阅层）：
 * - 按不可变 cueId 索引，支持只改文本、只改时间或两者同时改；
 * - 合并顺序：1A 清理 + 恢复原文 → 1B AI 审阅 → 本层手动修改 → 1C 歌词后置；
 * - 清除 AI 修改或切换歌词后置都不会影响本层。
 */

export interface ManualCueOverride {
  lines?: string[];
  timestamp?: string;
}

export type ManualOverridesMap = Record<string, ManualCueOverride>;

const SRT_TIME_PATTERN = /^(\d{2,3}):([0-5]\d):([0-5]\d),(\d{3})$/;
const SRT_TIMESTAMP_RANGE_PATTERN =
  /^(\d{2,3}):([0-5]\d):([0-5]\d),(\d{3})\s*-->\s*(\d{2,3}):([0-5]\d):([0-5]\d),(\d{3})$/;
/**
 * 宽松解析外部 SRT 时间戳：允许点号毫秒、1~3 位毫秒与 1~3 位小时，
 * 与 subtitleQa.parseSrtTimestamp 的解析范围保持一致，输出统一规范化为 `HH:MM:SS,mmm`。
 */
const LOOSE_TIMESTAMP_RANGE_PATTERN =
  /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})\s*-->\s*(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})$/;

function normalizeTimePart(hours: string, minutes: string, seconds: string, millis: string): string {
  return `${hours.padStart(2, '0')}:${minutes}:${seconds},${millis.padEnd(3, '0').slice(0, 3)}`;
}

export function isValidSrtTime(value: string): boolean {
  return SRT_TIME_PATTERN.test(value.trim());
}

export function parseSrtTimeToMs(value: string): number | null {
  const match = SRT_TIME_PATTERN.exec(value.trim());
  if (!match) return null;
  return (
    Number.parseInt(match[1], 10) * 3_600_000 +
    Number.parseInt(match[2], 10) * 60_000 +
    Number.parseInt(match[3], 10) * 1000 +
    Number.parseInt(match[4], 10)
  );
}

/** 严格校验 `HH:MM:SS,mmm --> HH:MM:SS,mmm`，并要求结束时间晚于开始时间。 */
export function isValidTimestampRange(start: string, end: string): boolean {
  const startMs = parseSrtTimeToMs(start);
  const endMs = parseSrtTimeToMs(end);
  if (startMs === null || endMs === null) return false;
  return endMs > startMs;
}

export function splitTimestampRange(
  timestamp: string,
): { start: string; end: string } | null {
  const match = LOOSE_TIMESTAMP_RANGE_PATTERN.exec(timestamp.trim());
  if (!match) return null;
  return {
    start: normalizeTimePart(match[1], match[2], match[3], match[4]),
    end: normalizeTimePart(match[5], match[6], match[7], match[8]),
  };
}

export function joinTimestampRange(start: string, end: string): string {
  return `${start.trim()} --> ${end.trim()}`;
}

export function normalizeCueLines(lines: readonly string[]): string[] {
  return lines.map((line) => line.trim()).filter(Boolean);
}

export function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/**
 * 校验单条手动覆盖，返回可读错误文案；合法时返回 null。
 * 空文本不允许保存，避免借编辑删除字幕。
 */
export function validateManualOverride(override: ManualCueOverride): string | null {
  if (override.lines !== undefined) {
    if (normalizeCueLines(override.lines).length === 0) return '字幕文本不能为空';
  }

  if (override.timestamp !== undefined) {
    const match = SRT_TIMESTAMP_RANGE_PATTERN.exec(override.timestamp.trim());
    if (!match) return '时间格式应为 HH:MM:SS,mmm';
    const start = `${match[1]}:${match[2]}:${match[3]},${match[4]}`;
    const end = `${match[5]}:${match[6]}:${match[7]},${match[8]}`;
    if (!isValidTimestampRange(start, end)) return '结束时间必须晚于开始时间';
  }

  return null;
}

function resolveOverride(
  cue: SubtitleCue,
  override: ManualCueOverride | undefined,
): { lines: string[]; timestamp: string; changed: boolean } {
  if (!override || validateManualOverride(override) !== null) {
    return { lines: [...cue.lines], timestamp: cue.timestamp, changed: false };
  }

  let lines = [...cue.lines];
  let timestamp = cue.timestamp;
  let changed = false;

  if (override.lines !== undefined) {
    const normalized = normalizeCueLines(override.lines);
    if (normalized.length > 0 && !sameLines(normalized, cue.lines)) {
      lines = normalized;
      changed = true;
    }
  }

  if (override.timestamp !== undefined) {
    const normalized = override.timestamp.trim();
    if (normalized !== cue.timestamp) {
      timestamp = normalized;
      changed = true;
    }
  }

  return { lines, timestamp, changed };
}

/** 按 cueId 原位应用手动修改，保留 cueId、index 与块顺序不变。 */
export function applyManualOverrides(
  cues: readonly SubtitleCue[],
  overrides: Readonly<ManualOverridesMap>,
): SubtitleCue[] {
  if (Object.keys(overrides).length === 0) {
    return cues.map((cue) => ({ ...cue, lines: [...cue.lines] }));
  }

  return cues.map((cue) => {
    const resolved = resolveOverride(cue, overrides[cue.cueId]);
    return { ...cue, lines: resolved.lines, timestamp: resolved.timestamp };
  });
}

const SPLIT_PART_OVERRIDE_KEY_PATTERN = /~s\d+$/;

/** 判断覆写 key 是否为拆分产物子段 key（如 `15~s0`）。 */
export function isSplitPartOverrideKey(key: string): boolean {
  return SPLIT_PART_OVERRIDE_KEY_PATTERN.test(key);
}

/**
 * 仅对拆分产物子条（`splitGroupId != null`）应用子段覆写，父条与非拆分条原样保留。
 * 拆分在手动覆写之后发生，因此子段文本必须在此处按子条 cueId（`父cueId~sN`）覆写，
 * 避免主文本层覆写父条导致拆分方案 stale。
 */
export function applySplitPartOverrides(
  cues: readonly SubtitleCue[],
  overrides: Readonly<ManualOverridesMap>,
): SubtitleCue[] {
  return cues.map((cue) => {
    if (cue.splitGroupId == null) return { ...cue, lines: [...cue.lines] };
    const resolved = resolveOverride(cue, overrides[cue.cueId]);
    return { ...cue, lines: resolved.lines, timestamp: resolved.timestamp };
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 删除指定父条对应的全部子段覆写 key（`^父cueId~s\d+$`）。
 * 不可变返回；没有命中时返回原引用，避免触发无意义的状态更新。
 */
export function pruneSplitPartOverrides(
  overrides: Readonly<ManualOverridesMap>,
  parentCueIds: Iterable<string>,
): ManualOverridesMap {
  const patterns = [...parentCueIds].map(
    (cueId) => new RegExp(`^${escapeRegExp(cueId)}~s\\d+$`),
  );
  if (patterns.length === 0) return overrides;

  let next: ManualOverridesMap | null = null;
  for (const key of Object.keys(overrides)) {
    if (!patterns.some((pattern) => pattern.test(key))) continue;
    next ??= { ...overrides };
    delete next[key];
  }
  return next ?? overrides;
}

/** 统计当前 cue 列表中真正生效（至少一个字段有差异）的手动修改条数。 */
export function countAppliedManualOverrides(
  cues: readonly SubtitleCue[],
  overrides: Readonly<ManualOverridesMap>,
): number {
  return listAppliedManualOverrideIds(cues, overrides).size;
}

/** 返回当前 cue 列表中真正生效（至少一个字段有差异）的手动修改 cueId 集合。 */
export function listAppliedManualOverrideIds(
  cues: readonly SubtitleCue[],
  overrides: Readonly<ManualOverridesMap>,
): Set<string> {
  const ids = new Set<string>();
  for (const cue of cues) {
    if (resolveOverride(cue, overrides[cue.cueId]).changed) ids.add(cue.cueId);
  }
  return ids;
}

/** 判断两份手动覆盖内容是否等价（忽略字段顺序）。 */
export function sameManualOverride(
  a: ManualCueOverride | undefined,
  b: ManualCueOverride | undefined,
): boolean {
  if (!a || !b) return a === b;
  const linesEqual =
    a.lines === undefined
      ? b.lines === undefined
      : b.lines !== undefined && sameLines(a.lines, b.lines);
  return linesEqual && a.timestamp === b.timestamp;
}

/**
 * AI 审阅覆盖生效时，剥离命中的 cueId 上旧的手动文本覆盖（保留时间戳），
 * 避免 1B AI -> 手动层的合成顺序把新 AI 文本再次覆写。
 */
export function stripManualOverrideLines(
  overrides: Readonly<ManualOverridesMap>,
  cueIds: Iterable<string>,
): ManualOverridesMap {
  let next: ManualOverridesMap | null = null;
  for (const cueId of cueIds) {
    const existing = overrides[cueId];
    if (!existing || existing.lines === undefined) continue;
    next ??= { ...overrides };
    const rest: ManualCueOverride = { ...existing };
    delete rest.lines;
    if (rest.timestamp !== undefined) next[cueId] = rest;
    else delete next[cueId];
  }
  return next ?? overrides;
}

/**
 * 比较「未手改基准」与编辑结果，只保留确有差异的字段；
 * 完全一致返回 null（调用方应移除该 cue 的覆盖）。
 */
export function buildManualOverride(
  base: SubtitleCue,
  next: { lines: readonly string[]; timestamp: string },
): ManualCueOverride | null {
  const override: ManualCueOverride = {};

  const nextLines = normalizeCueLines(next.lines);
  if (nextLines.length > 0 && !sameLines(nextLines, base.lines)) {
    override.lines = nextLines;
  }

  const nextTimestamp = next.timestamp.trim();
  if (SRT_TIMESTAMP_RANGE_PATTERN.test(nextTimestamp)) {
    // 与基准按「规范化后的时间范围」比较：点号毫秒 / 1 位小时的原始写法不会被误判成改时间
    const baseParts = splitTimestampRange(base.timestamp);
    const baseTimestamp = baseParts
      ? joinTimestampRange(baseParts.start, baseParts.end)
      : base.timestamp;
    if (nextTimestamp !== baseTimestamp) {
      override.timestamp = nextTimestamp;
    }
  }

  return override.lines !== undefined || override.timestamp !== undefined ? override : null;
}

export function removeManualOverride(
  overrides: Readonly<ManualOverridesMap>,
  cueId: string,
): ManualOverridesMap {
  if (!(cueId in overrides)) return { ...overrides };
  const next = { ...overrides };
  delete next[cueId];
  return next;
}
