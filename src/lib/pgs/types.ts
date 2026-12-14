/**
 * ASS → PGS 模块的共享契约。
 *
 * 这里的类型同时被 API 路由、渲染引擎与前端消费，修改时必须与
 * `src/app/api/pgs/*` 的响应结构保持一致。
 */

export const PGS_ENGINE_IDS = ['mkvtool', 'ass2bdnxml'] as const;
export type PgsEngineId = (typeof PGS_ENGINE_IDS)[number];

/**
 * 冻结的画幅档位。引擎内部各自映射为自身 CLI 取值：
 * - mkvtool: `720p` / `1080p` / `2160p`（`4k` 等价）
 * - ass2bdnxml: `720p` / `1080p` / `3840*2160`
 */
export const PGS_RESOLUTIONS = ['1920x1080', '3840x2160', '1280x720'] as const;
export type PgsResolution = (typeof PGS_RESOLUTIONS)[number];

export const PGS_FPS = ['23.976', '24', '25', '29.97', '30', '50', '59.94', '60'] as const;
export type PgsFps = (typeof PGS_FPS)[number];

export type PgsJobStatus = 'queued' | 'rendering' | 'done' | 'failed' | 'cancelled';

/**
 * 引擎不可用的结构化原因，供前端区分「文件不存在」与「找到但运行出错」。
 * - `not_found`：可执行文件不存在 / PATH 中找不到
 * - `exec_failed`：文件存在但启动失败、非 0 退出或权限/架构问题
 * - `timeout`：探测或运行超时
 * - `disabled`：被 PGS_ENABLED_ENGINES 显式禁用
 */
export type PgsEngineReasonCode = 'not_found' | 'exec_failed' | 'timeout' | 'disabled';

export type PgsFontSource = 'builtin' | 'custom' | 'system';

export interface PgsJobSnapshot {
  id: string;
  status: PgsJobStatus;
  fileName: string;
  outputFileName: string;
  engine: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  fallbackFont: string | null;
  queuePosition: number;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  elapsedMs: number;
  expiresAt: number | null;
  outputSizeBytes: number | null;
  error: string | null;
  errorCode: string | null;
  /** 引擎 stderr/stdout 的脱敏关键行，供界面展开查看。 */
  errorDetail: string | null;
  /**
   * 仅当 `status === 'done'` 且 `.sup` 产物已按 TTL 清理时为 `true`。
   * 任务记录本身仍会保留到 `metadataTtlMs`，用于告诉用户“渲染成功但产物已清理”。
   */
  artifactExpired?: boolean;
}

export interface PgsEngineCapability {
  id: PgsEngineId;
  label: string;
  available: boolean;
  version?: string;
  reason?: string;
  /** 结构化失败原因，便于前端给出针对性指引。 */
  reasonCode?: PgsEngineReasonCode;
  /** 已脱敏的 stderr / 报错摘要（可能为空）。 */
  reasonDetail?: string;
  supportedResolutions: PgsResolution[];
  supportedFps: PgsFps[];
}

export interface PgsLimits {
  maxAssBytes: number;
  maxQueueSize: number;
  maxConcurrency: number;
  jobTimeoutMs: number;
  jobTtlMs: number;
  /** 终态任务元数据保留时长（产物清理后记录仍可供查询/展示）。 */
  metadataTtlMs: number;
  /** 最多保留的终态元数据条数，超出按完成时间淘汰最旧的。 */
  maxTerminalJobs: number;
}

export interface PgsCapabilities {
  available: boolean;
  defaultEngine: PgsEngineId | null;
  engines: PgsEngineCapability[];
  fontCheckAvailable: boolean;
  fonts: {
    builtinCount: number;
    customCount: number;
    totalCount: number;
  };
  limits: PgsLimits;
}

export interface PgsFontUsages {
  styles: string[];
  inlineCount: number;
}

export interface PgsFontIssue {
  name: string;
  normalizedName: string;
  isVertical: boolean;
  usages: PgsFontUsages;
}

/** 命中字体的来源，供前端展示「内置 / 自定义 / 系统」标签。 */
export interface PgsMatchedFontIssue extends PgsFontIssue {
  source: PgsFontSource;
}

export interface PgsFontCheckResult {
  matched: PgsMatchedFontIssue[];
  missing: PgsFontIssue[];
  availableFonts: Array<{ family: string; source: PgsFontSource }>;
}

export interface PgsApiError {
  error: string;
  code?: string;
}

/** 任务创建入参（已通过路由层校验）。 */
export interface PgsJobInput {
  assContent: string;
  /** 已清洗的基名（不含扩展名）；对外 `fileName` / `outputFileName` 由此派生。 */
  baseName: string;
  engine: PgsEngineId;
  resolution: PgsResolution;
  fps: PgsFps;
  fallbackFont: string | null;
}

export function isPgsResolution(value: unknown): value is PgsResolution {
  return typeof value === 'string' && (PGS_RESOLUTIONS as readonly string[]).includes(value);
}

export function isPgsFps(value: unknown): value is PgsFps {
  return typeof value === 'string' && (PGS_FPS as readonly string[]).includes(value);
}

export function isPgsEngineId(value: unknown): value is PgsEngineId {
  return typeof value === 'string' && (PGS_ENGINE_IDS as readonly string[]).includes(value);
}
