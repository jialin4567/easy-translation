import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PGS_FPS, PGS_RESOLUTIONS, type PgsResolution } from '../types';
import {
  PgsEngineError,
  assertPgsMagic,
  moveFile,
  runProcess,
} from './common';
import type { EngineProbeResult, EngineRenderRequest, EngineRenderResult, PgsEngine } from './types';

/**
 * 主引擎：`MkvAutoSubset/MkvAutoSubset` 的静态 `mkvtool`（v5.6.4 实测）。
 *
 * 关键实测结论（Milestone 0）：
 * - `--resolution` 接受 `720p` / `1080p` / `2160p`（`4k` 等价，均输出 3840×2160）；
 * - `--framerate` 接受 8 档标准值，时间轴按帧栅格对齐；
 * - 必须显式 `--enable-pgs-output`，否则只做字体子集化；
 * - 产物为同名 `.pgs`（内容即标准 PGS，魔数 `50 47`），改名 `.sup` 即可；
 * - 纯静态二进制，裸 Alpine 无需 fontconfig/libass。
 */

export const MKVTOOL_RESOLUTION_ARG: Record<PgsResolution, string> = {
  '1920x1080': '1080p',
  '3840x2160': '2160p',
  '1280x720': '720p',
};

export interface MkvtoolArgInput {
  assPath: string;
  fontDir: string;
  cacheDir: string;
  resolution: PgsResolution;
  fps: string;
}

/** 纯函数：argv 全部来自白名单，杜绝把用户输入拼进命令。 */
export function buildMkvtoolArgs(input: MkvtoolArgInput): string[] {
  const resolution = MKVTOOL_RESOLUTION_ARG[input.resolution];
  if (!resolution) {
    throw new PgsEngineError('ENGINE_SPAWN_FAILED', '不支持的输出分辨率');
  }
  if (!(PGS_FPS as readonly string[]).includes(input.fps)) {
    throw new PgsEngineError('ENGINE_SPAWN_FAILED', '不支持的输出帧率');
  }
  return [
    's',
    input.assPath,
    '-f',
    input.fontDir,
    '--enable-pgs-output',
    '--resolution',
    resolution,
    '--framerate',
    input.fps,
    '--font-cache-dir',
    input.cacheDir,
    '--no-font-check',
  ];
}

export async function probeMkvtool(bin: string): Promise<EngineProbeResult> {
  try {
    const result = await runProcess(bin, ['version'], { timeoutMs: 5_000 });
    const versionMatch = /v(\d+\.\d+\.\d+)/.exec(result.stdout);
    return { available: true, version: versionMatch ? versionMatch[1] : undefined };
  } catch (error) {
    if (error instanceof PgsEngineError) {
      switch (error.code) {
        case 'ENGINE_NOT_FOUND':
          return {
            available: false,
            reasonCode: 'not_found',
            reason: '未找到 mkvtool 可执行文件',
          };
        case 'ENGINE_TIMEOUT':
          return {
            available: false,
            reasonCode: 'timeout',
            reason: '探测 mkvtool 超时',
            ...(error.detail ? { reasonDetail: error.detail } : {}),
          };
        case 'ENGINE_SPAWN_FAILED':
        case 'ENGINE_FAILED':
          return {
            available: false,
            reasonCode: 'exec_failed',
            reason: 'mkvtool 运行出错',
            reasonDetail: error.detail ?? error.message,
          };
        default:
          return {
            available: false,
            reasonCode: 'exec_failed',
            reason: error.message,
            ...(error.detail ? { reasonDetail: error.detail } : {}),
          };
      }
    }
    return { available: false, reasonCode: 'exec_failed', reason: '引擎探测失败' };
  }
}

export async function renderWithMkvtool(
  request: EngineRenderRequest,
): Promise<EngineRenderResult> {
  const { assPath, workDir, fontDir, resolution, fps, timeoutMs, signal, bin } = request;
  const cacheDir = path.join(workDir, 'font-cache');
  await fs.mkdir(cacheDir, { recursive: true });

  const args = buildMkvtoolArgs({ assPath, fontDir, cacheDir, resolution, fps });
  await runProcess(bin, args, { cwd: workDir, timeoutMs, signal });

  // mkvtool 以“输入同名 + .pgs”落到输入文件旁。
  const produced = path.join(workDir, `${path.basename(assPath, path.extname(assPath))}.pgs`);
  await assertPgsMagic(produced);

  const outputPath = path.join(workDir, 'output.sup');
  await moveFile(produced, outputPath);
  const stat = await fs.stat(outputPath);
  return { outputPath, sizeBytes: stat.size };
}

export const mkvtoolEngine: PgsEngine = {
  id: 'mkvtool',
  label: 'mkvtool（MkvAutoSubset）',
  supportedResolutions: [...PGS_RESOLUTIONS],
  supportedFps: [...PGS_FPS],
  probe: probeMkvtool,
  render: renderWithMkvtool,
};
