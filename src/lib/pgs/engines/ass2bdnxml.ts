import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PGS_FPS, PGS_RESOLUTIONS, type PgsResolution } from '../types';
import { PgsEngineError, assertPgsMagic, runProcess } from './common';
import type { EngineProbeResult, EngineRenderRequest, EngineRenderResult, PgsEngine } from './types';

/**
 * 备引擎：`Masaiki/ass2bdnxml` v1.10。
 *
 * 与主引擎的差异（Milestone 0 实测）：
 * - 依赖系统 libass / libpng / fontconfig，必须与运行镜像同基底编译；
 * - `-v` 只内置 `720p`/`1080p`/`1440p`/`2k`，3840×2160 需用自定义写法 `3840*2160`；
 * - 通过 `fontconfig` 找字体，需要临时 `FONTCONFIG_FILE`；
 * - 直接输出 `.sup`，魔数同为 `50 47`。
 */

export const ASS2BDNXML_RESOLUTION_ARG: Record<PgsResolution, string> = {
  '1920x1080': '1080p',
  '3840x2160': '3840*2160',
  '1280x720': '720p',
};

export interface Ass2BdnXmlArgInput {
  assPath: string;
  outputPath: string;
  resolution: PgsResolution;
  fps: string;
}

export function buildAss2BdnXmlArgs(input: Ass2BdnXmlArgInput): string[] {
  const resolution = ASS2BDNXML_RESOLUTION_ARG[input.resolution];
  if (!resolution) {
    throw new PgsEngineError('ENGINE_SPAWN_FAILED', '不支持的输出分辨率');
  }
  if (!(PGS_FPS as readonly string[]).includes(input.fps)) {
    throw new PgsEngineError('ENGINE_SPAWN_FAILED', '不支持的输出帧率');
  }
  return [
    '-v',
    resolution,
    '-f',
    input.fps,
    // 使用 ASS 事件的精确时间，避免默认按帧取整造成偏移。
    '--sup-high-precision',
    '-o',
    input.outputPath,
    input.assPath,
  ];
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function writeFontconfigFile(workDir: string, fontDir: string): Promise<string> {
  const configPath = path.join(workDir, 'fonts.conf');
  const content = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${escapeXml(fontDir)}</dir>
  <cachedir>${escapeXml(path.join(workDir, 'font-cache'))}</cachedir>
</fontconfig>
`;
  await fs.writeFile(configPath, content, 'utf8');
  return configPath;
}

export async function probeAss2BdnXml(bin: string): Promise<EngineProbeResult> {
  try {
    // 不带参数时打印 usage 并以非 0 退出：能拉起进程即视为可用。
    await runProcess(bin, [], { timeoutMs: 5_000 });
    return { available: true };
  } catch (error) {
    if (error instanceof PgsEngineError) {
      // usage 模式本来就以非 0 退出，但必须确认输出确实是 ass2bdnxml 的用法提示，
      // 否则文件虽存在却可能因权限/架构/损坏而无法运行，不能误判为可用。
      if (error.code === 'ENGINE_FAILED') {
        // 仅凭错误里出现程序名（例如权限错误中的 /opt/ass2bdnxml）不能判定可用：
        // 必须是以 usage / options / 参数占位符形式打印的用法提示。
        const detail = error.detail ?? '';
        const usageLike = /\busage\b/i.test(detail) || /ass2bdnxml[^\n]*(?:--?[A-Za-z]|[<[])/i.test(detail);
        if (usageLike) return { available: true };
        return {
          available: false,
          reasonCode: 'exec_failed',
          reason: 'ass2bdnxml 运行出错',
          ...(error.detail ? { reasonDetail: error.detail } : {}),
        };
      }
      if (error.code === 'ENGINE_NOT_FOUND') {
        return {
          available: false,
          reasonCode: 'not_found',
          reason: '未找到 ass2bdnxml 可执行文件',
        };
      }
      if (error.code === 'ENGINE_TIMEOUT') {
        return {
          available: false,
          reasonCode: 'timeout',
          reason: '探测 ass2bdnxml 超时',
          ...(error.detail ? { reasonDetail: error.detail } : {}),
        };
      }
      return {
        available: false,
        reasonCode: 'exec_failed',
        reason: 'ass2bdnxml 运行出错',
        ...(error.detail ? { reasonDetail: error.detail } : {}),
      };
    }
    return { available: false, reasonCode: 'exec_failed', reason: '引擎探测失败' };
  }
}

export async function renderWithAss2BdnXml(
  request: EngineRenderRequest,
): Promise<EngineRenderResult> {
  const { assPath, workDir, fontDir, resolution, fps, timeoutMs, signal, bin } = request;
  const configPath = await writeFontconfigFile(workDir, fontDir);
  const outputPath = path.join(workDir, 'output.sup');
  const args = buildAss2BdnXmlArgs({ assPath, outputPath, resolution, fps });

  await runProcess(bin, args, {
    cwd: workDir,
    timeoutMs,
    signal,
    env: { ...process.env, FONTCONFIG_FILE: configPath },
  });

  await assertPgsMagic(outputPath);
  const stat = await fs.stat(outputPath);
  return { outputPath, sizeBytes: stat.size };
}

export const ass2bdnxmlEngine: PgsEngine = {
  id: 'ass2bdnxml',
  label: 'ass2bdnxml（Masaiki）',
  supportedResolutions: [...PGS_RESOLUTIONS],
  supportedFps: [...PGS_FPS],
  probe: probeAss2BdnXml,
  render: renderWithAss2BdnXml,
};
