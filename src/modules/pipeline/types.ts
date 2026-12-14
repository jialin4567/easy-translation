import { createId } from '@/lib/id';

/** 跨页流水线中转槽位：第 1 页 -> 第 2 页 / 第 2 页 -> 第 3 页 / 第 3 页 -> 第 4 页 */
export type PipelineSlot = 'translate' | 'srt-to-ass' | 'ass-to-pgs';

export type PipelineSourceStep = 'clean' | 'translate' | 'srt-to-ass';

/** 跨页传递的字幕文件格式 */
export type PipelineFileFormat = 'srt' | 'ass';

/** 跨页传递的统一文件模型（内容均为 UTF-8 文本） */
export interface PipelineFile {
  id: string;
  /** 已彻底清洗的文件基础名，不含扩展名与历史流水线后缀 */
  baseName: string;
  /** 流转时使用的干净文件名，按 format 固定为 `${baseName}.srt` / `.ass` */
  fileName: string;
  /** SRT / ASS 文本内容 */
  content: string;
  /** 产生该中转文件的来源步骤 */
  sourceStep: PipelineSourceStep;
  /** 字幕条数（用于头部徽标与提示） */
  cueCount: number;
  /** 文件格式，缺省视为 srt（兼容旧版持久化数据） */
  format?: PipelineFileFormat;
  createdAt: number;
}

/**
 * 常见流水线后缀（不区分大小写），仅允许出现在文件名末尾。
 * 按“长后缀优先”匹配，并循环剥离，避免 `_cleaned_reordered_bilingual_zh`
 * 这类历史导出名在 1 -> 2 -> 3 页流转中不断叠加。
 */
const PIPELINE_SUFFIX_RE =
  /_(?:cleaned[_-]?reordered|reordered|cleaned|clean|bilingual|translated|zh)$/i;

/**
 * 从任意字幕文件名中提取干净的基础名：
 * - 去除目录部分；
 * - 去除 `.srt` / `.ass` 扩展名；
 * - 循环去除 `_clean` / `_cleaned` / `_bilingual` / `_zh` / `_translated`
 *   以及清理页历史导出后缀 `_cleaned_reordered` / `_reordered`。
 */
export function normalizeBaseName(filename: string): string {
  const raw = typeof filename === 'string' ? filename.trim() : '';
  if (!raw) return 'subtitle';

  let base = raw.replace(/^.*[\\/]/, '');

  let previous = '';
  while (base && base !== previous) {
    previous = base;
    base = base.replace(/\.(?:srt|ass)$/i, '').trim();
    base = base.replace(PIPELINE_SUFFIX_RE, '').trim();
  }

  return base || 'subtitle';
}

export interface CreatePipelineFileInput {
  fileName: string;
  content: string;
  sourceStep: PipelineSourceStep;
  cueCount?: number;
  format?: PipelineFileFormat;
  id?: string;
  createdAt?: number;
}

/** 创建标准化的跨页中转文件，确保 fileName 永远基于干净的 baseName。 */
export function createPipelineFile(input: CreatePipelineFileInput): PipelineFile {
  const baseName = normalizeBaseName(input.fileName);
  const format: PipelineFileFormat = input.format === 'ass' ? 'ass' : 'srt';
  return {
    id: input.id ?? createId(),
    baseName,
    fileName: `${baseName}.${format}`,
    content: input.content,
    sourceStep: input.sourceStep,
    cueCount: Math.max(0, input.cueCount ?? 0),
    format,
    createdAt: input.createdAt ?? Date.now(),
  };
}
