import { existsSync } from 'node:fs';
import path from 'node:path';
import { PGS_ENGINE_IDS, type PgsEngineId, type PgsLimits, isPgsEngineId } from './types';

/** 每次调用都重新读取 env：容器内改配置或测试覆盖都不需要重启进程。 */

const DEFAULT_LIMITS: PgsLimits = {
  maxAssBytes: 10 * 1024 * 1024,
  maxQueueSize: 5,
  maxConcurrency: 1,
  jobTimeoutMs: 600_000,
  jobTtlMs: 3_600_000,
  metadataTtlMs: 86_400_000,
  maxTerminalJobs: 50,
};

function readInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function getPgsLimits(): PgsLimits {
  return {
    maxAssBytes: readInt('PGS_MAX_ASS_BYTES', DEFAULT_LIMITS.maxAssBytes, 1024, 512 * 1024 * 1024),
    maxQueueSize: readInt('PGS_MAX_QUEUE', DEFAULT_LIMITS.maxQueueSize, 0, 100),
    maxConcurrency: readInt('PGS_MAX_CONCURRENCY', DEFAULT_LIMITS.maxConcurrency, 1, 8),
    jobTimeoutMs: readInt('PGS_JOB_TIMEOUT_MS', DEFAULT_LIMITS.jobTimeoutMs, 1_000, 3_600_000),
    jobTtlMs: readInt('PGS_JOB_TTL_MS', DEFAULT_LIMITS.jobTtlMs, 1_000, 24 * 3_600_000),
    metadataTtlMs: readInt(
      'PGS_JOB_METADATA_TTL_MS',
      DEFAULT_LIMITS.metadataTtlMs,
      1_000,
      30 * 24 * 3_600_000,
    ),
    maxTerminalJobs: readInt('PGS_MAX_TERMINAL_JOBS', DEFAULT_LIMITS.maxTerminalJobs, 1, 500),
  };
}

export interface PgsEngineConfig {
  /** `PGS_ENABLED_ENGINES` 未配置时返回 null，表示“探测到哪个用哪个”。 */
  enabledEngines: PgsEngineId[] | null;
  defaultEngine: PgsEngineId | null;
  mkvtoolBin: string;
  ass2bdnxmlBin: string;
  /** `PGS_FONT_DIR`：额外字体目录（`path.delimiter` 分隔），与内置/自定义字体池合并。 */
  extraFontDirs: string[];
}

function parseEngineList(raw: string | undefined): PgsEngineId[] | null {
  const text = raw?.trim();
  if (!text) return null;
  const ids = text
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is PgsEngineId => isPgsEngineId(item));
  if (ids.length === 0) return null;
  return ids.filter((id, index) => ids.indexOf(id) === index);
}

/** Windows / 非 Windows 下 `bin/` 目录中允许的 mkvtool 文件名（按优先级）。 */
const MKVTOOL_WINDOWS_BIN_NAMES = [
  'mkvtool.exe',
  'mkvtool-windows-amd64.exe',
  'mkvtool-windows-arm64.exe',
] as const;
const MKVTOOL_POSIX_BIN_NAMES = ['mkvtool', 'mkvtool-linux-amd64', 'mkvtool-linux-arm64'] as const;

export interface ResolveMkvtoolBinOptions {
  /** 只读取 `PGS_MKVTOOL_BIN`，允许测试传入最小对象。 */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  cwd?: string;
  /** 注入文件存在性检查，便于单元测试；默认 `fs.existsSync`。 */
  fileExists?: (filePath: string) => boolean;
}

/**
 * 解析 mkvtool 可执行文件路径：
 * 1. `PGS_MKVTOOL_BIN` 显式覆盖（原样返回，交给运行期报错）；
 * 2. 项目 `bin/` 目录下的平台相关文件名（Windows 优先 `.exe`）；
 * 3. 项目根目录下的同名文件（Windows 本机用户常直接放在根目录）；
 * 4. 回退到 PATH 中的 `mkvtool` / `mkvtool.exe`。
 *
 * Docker 镜像通过 `PGS_MKVTOOL_BIN=/usr/local/bin/mkvtool` 命中第 1 条；
 * Windows 本机直跑时用户把下载的 exe 放进 `bin/` 或项目根目录即可命中第 2/3 条。
 */
export function resolveMkvtoolBin(options: ResolveMkvtoolBinOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const fileExists = options.fileExists ?? existsSync;

  const fromEnv = env.PGS_MKVTOOL_BIN?.trim();
  if (fromEnv) return fromEnv;

  const names = platform === 'win32' ? MKVTOOL_WINDOWS_BIN_NAMES : MKVTOOL_POSIX_BIN_NAMES;
  for (const name of names) {
    const candidate = path.join(cwd, 'bin', name);
    if (fileExists(candidate)) return candidate;
  }

  // 兜底：部分 Windows 用户直接把 exe 放在项目根目录。放在 PATH 回退之前检查，
  // 避免明明根目录有引擎却只拿到 PATH 里的命令名而无法通过存在性探测。
  for (const name of names) {
    const candidate = path.join(cwd, name);
    if (fileExists(candidate)) return candidate;
  }

  return platform === 'win32' ? 'mkvtool.exe' : 'mkvtool';
}

export function getPgsEngineConfig(): PgsEngineConfig {
  const enabledRaw = process.env.PGS_ENABLED_ENGINES;
  const enabledEngines = parseEngineList(enabledRaw);
  const defaultRaw = process.env.PGS_DEFAULT_ENGINE?.trim().toLowerCase();
  const defaultEngine = isPgsEngineId(defaultRaw) ? defaultRaw : null;

  const fontDirRaw = process.env.PGS_FONT_DIR?.trim();
  const extraFontDirs = fontDirRaw
    ? fontDirRaw
        .split(path.delimiter)
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

  return {
    // 显式配置为空列表时视为全部禁用，交给 registry 处理。
    enabledEngines: enabledRaw?.trim() ? enabledEngines ?? [] : null,
    defaultEngine,
    mkvtoolBin: resolveMkvtoolBin({ env: process.env }),
    ass2bdnxmlBin: process.env.PGS_ASS2BDNXML_BIN?.trim() || 'ass2bdnxml',
    extraFontDirs,
  };
}

export function allEngineIds(): readonly PgsEngineId[] {
  return PGS_ENGINE_IDS;
}
