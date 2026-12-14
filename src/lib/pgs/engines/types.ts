import type { PgsEngineId, PgsEngineReasonCode, PgsFps, PgsResolution } from '../types';

export interface EngineRenderRequest {
  /** 已写入临时目录的 ASS 绝对路径。 */
  assPath: string;
  /** 任务专属临时目录，引擎只能在此目录内读写。 */
  workDir: string;
  /** 聚合后的字体目录（符号链接或拷贝）。 */
  fontDir: string;
  resolution: PgsResolution;
  fps: PgsFps;
  timeoutMs: number;
  signal?: AbortSignal;
  bin: string;
}

export interface EngineRenderResult {
  /** 已校验魔数并改名为 `.sup` 的产物路径。 */
  outputPath: string;
  sizeBytes: number;
}

export interface EngineProbeResult {
  available: boolean;
  version?: string;
  reason?: string;
  reasonCode?: PgsEngineReasonCode;
  /** 已脱敏的 stderr / 报错摘要，供界面展开查看。 */
  reasonDetail?: string;
}

export interface PgsEngine {
  id: PgsEngineId;
  label: string;
  supportedResolutions: PgsResolution[];
  supportedFps: PgsFps[];
  probe(bin: string): Promise<EngineProbeResult>;
  render(request: EngineRenderRequest): Promise<EngineRenderResult>;
}
