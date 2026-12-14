import { NextRequest } from 'next/server';
import { getPgsLimits } from '@/lib/pgs/config';
import { detectCapabilities } from '@/lib/pgs/engines/registry';
import { checkAssFonts } from '@/lib/pgs/fonts';
import { pgsErrorResponse, pgsJsonResponse, readJsonBody } from '@/lib/pgs/http';
import { PgsQueueFullError, getPgsJobManager } from '@/lib/pgs/jobManager';
import {
  applyFallbackFonts,
  extractAssFonts,
  sanitizeBaseName,
  validateAssContent,
} from '@/lib/pgs/normalize';
import {
  isPgsEngineId,
  isPgsFps,
  isPgsResolution,
  type PgsCapabilities,
  type PgsEngineId,
  type PgsFontCheckResult,
  type PgsFps,
  type PgsResolution,
} from '@/lib/pgs/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const BODY_OVERHEAD_BYTES = 64 * 1024;
const MAX_FALLBACK_FONT_LENGTH = 200;

interface CreateJobPayload {
  assContent?: unknown;
  fileName?: unknown;
  engine?: unknown;
  resolution?: unknown;
  fps?: unknown;
  fallbackFont?: unknown;
}

export async function POST(request: NextRequest) {
  const limits = getPgsLimits();
  const body = await readJsonBody(request, limits.maxAssBytes * 2 + BODY_OVERHEAD_BYTES);
  if (!body.ok) return pgsErrorResponse(body.status, body.message, body.code);

  const payload = body.value as CreateJobPayload | null;
  if (!payload || typeof payload !== 'object') {
    return pgsErrorResponse(400, '请求体结构不合法', 'INVALID_BODY');
  }

  const validation = validateAssContent(payload.assContent, limits.maxAssBytes);
  if (!validation.ok) {
    const status = validation.code === 'ASS_TOO_LARGE' ? 413 : 400;
    return pgsErrorResponse(status, validation.message, validation.code);
  }

  if (!isPgsResolution(payload.resolution)) {
    return pgsErrorResponse(400, '不支持的分辨率', 'UNSUPPORTED_RESOLUTION');
  }
  if (!isPgsFps(payload.fps)) {
    return pgsErrorResponse(400, '不支持的帧率', 'UNSUPPORTED_FPS');
  }
  const resolution: PgsResolution = payload.resolution;
  const fps: PgsFps = payload.fps;

  let requestedEngine: PgsEngineId | null = null;
  if (payload.engine !== undefined && payload.engine !== null) {
    if (!isPgsEngineId(payload.engine)) {
      return pgsErrorResponse(400, '不支持的渲染引擎', 'UNSUPPORTED_ENGINE');
    }
    requestedEngine = payload.engine;
  }

  let fallbackFont: string | null = null;
  if (payload.fallbackFont !== undefined && payload.fallbackFont !== null) {
    if (typeof payload.fallbackFont !== 'string') {
      return pgsErrorResponse(400, 'fallbackFont 必须是字符串', 'INVALID_FALLBACK_FONT');
    }
    const trimmed = payload.fallbackFont.trim();
    if (trimmed.length > MAX_FALLBACK_FONT_LENGTH) {
      return pgsErrorResponse(400, 'fallbackFont 过长', 'INVALID_FALLBACK_FONT');
    }
    fallbackFont = trimmed || null;
  }

  let capabilities: PgsCapabilities;
  try {
    capabilities = await detectCapabilities();
  } catch (error) {
    console.error(
      '[pgs] detectCapabilities failed',
      error instanceof Error ? error.message : String(error),
    );
    return pgsErrorResponse(503, '渲染引擎能力探测失败，请稍后重试', 'ENGINE_UNAVAILABLE');
  }
  const engineId = requestedEngine ?? capabilities.defaultEngine;
  if (!engineId) {
    const reasons = capabilities.engines
      .filter((item) => !item.available && item.reason)
      .map((item) => `${item.id}: ${item.reason}`)
      .join('；');
    return pgsErrorResponse(
      503,
      reasons ? `没有可用的 PGS 渲染引擎（${reasons}）` : '没有可用的 PGS 渲染引擎',
      'ENGINE_UNAVAILABLE',
    );
  }
  const capability = capabilities.engines.find((item) => item.id === engineId);
  if (!capability?.available) {
    const reason = capability?.reason?.trim();
    return pgsErrorResponse(
      503,
      reason ? `所选渲染引擎不可用：${reason}` : '所选渲染引擎不可用',
      'ENGINE_UNAVAILABLE',
    );
  }
  if (!capability.supportedResolutions.includes(resolution)) {
    return pgsErrorResponse(400, '该引擎不支持此分辨率', 'UNSUPPORTED_RESOLUTION');
  }
  if (!capability.supportedFps.includes(fps)) {
    return pgsErrorResponse(400, '该引擎不支持此帧率', 'UNSUPPORTED_FPS');
  }

  // 仅在显式提供 fallbackFont 时才做字体替换：绝不静默改写用户字体选择。
  let assContent = validation.text;
  if (fallbackFont) {
    const usages = extractAssFonts(assContent);
    let fonts: PgsFontCheckResult;
    try {
      fonts = await checkAssFonts(usages);
    } catch (error) {
      console.error(
        '[pgs] checkAssFonts failed',
        error instanceof Error ? error.message : String(error),
      );
      return pgsErrorResponse(500, '字体检查失败', 'FONT_CHECK_FAILED');
    }
    if (fonts.missing.length > 0) {
      assContent = applyFallbackFonts(assContent, fonts.missing, fallbackFont);
    }
  }

  const baseName = sanitizeBaseName(typeof payload.fileName === 'string' ? payload.fileName : '');

  try {
    const snapshot = await getPgsJobManager().createJob({
      assContent,
      baseName,
      engine: engineId,
      resolution,
      fps,
      fallbackFont,
    });
    return pgsJsonResponse(snapshot, 202);
  } catch (error) {
    if (error instanceof PgsQueueFullError) {
      return pgsErrorResponse(503, error.message, error.code);
    }
    return pgsErrorResponse(500, '创建渲染任务失败', 'JOB_CREATE_FAILED');
  }
}
