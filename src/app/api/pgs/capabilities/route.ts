import { getPgsLimits } from '@/lib/pgs/config';
import { detectCapabilities } from '@/lib/pgs/engines/registry';
import { pgsJsonResponse } from '@/lib/pgs/http';
import {
  PGS_ENGINE_IDS,
  PGS_FPS,
  PGS_RESOLUTIONS,
  type PgsCapabilities,
  type PgsEngineId,
} from '@/lib/pgs/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ENGINE_LABELS: Record<PgsEngineId, string> = {
  mkvtool: 'mkvtool（MkvAutoSubset）',
  ass2bdnxml: 'ass2bdnxml（Masaiki）',
};

/**
 * 探测过程中的任何异常都不能把能力接口打成 500：
 * 前端依赖该接口决定是否显示渲染入口，裸 500 会退化成“无法获取渲染服务能力”。
 * 这里返回结构完整的降级对象，前端可据 reasonCode 显示明确排障提示。
 */
function degradedCapabilities(): PgsCapabilities {
  return {
    available: false,
    defaultEngine: null,
    engines: PGS_ENGINE_IDS.map((id) => ({
      id,
      label: ENGINE_LABELS[id],
      available: false,
      reasonCode: 'exec_failed',
      reason: '渲染引擎能力探测失败',
      reasonDetail: '服务端探测引擎时发生异常，请查看容器日志后点击「重新检测」。',
      supportedResolutions: [...PGS_RESOLUTIONS],
      supportedFps: [...PGS_FPS],
    })),
    fontCheckAvailable: false,
    fonts: { builtinCount: 0, customCount: 0, totalCount: 0 },
    limits: getPgsLimits(),
  };
}

/** 实时探测引擎与字体池，不使用任何缓存，容器内换二进制后立即生效。 */
export async function GET() {
  try {
    const capabilities = await detectCapabilities();
    return pgsJsonResponse(capabilities);
  } catch (error) {
    console.error(
      '[pgs] capabilities probe failed',
      error instanceof Error ? error.message : String(error),
    );
    return pgsJsonResponse(degradedCapabilities());
  }
}
