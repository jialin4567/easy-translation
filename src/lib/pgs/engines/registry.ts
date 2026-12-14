import { getPgsEngineConfig, getPgsLimits } from '../config';
import { getPgsFontCatalog } from '../fonts';
import { PGS_ENGINE_IDS, type PgsCapabilities, type PgsEngineId } from '../types';
import { ass2bdnxmlEngine } from './ass2bdnxml';
import { mkvtoolEngine } from './mkvtool';
import type { EngineRenderRequest, EngineRenderResult, PgsEngine } from './types';

const ENGINES: Record<PgsEngineId, PgsEngine> = {
  mkvtool: mkvtoolEngine,
  ass2bdnxml: ass2bdnxmlEngine,
};

export function getEngine(id: PgsEngineId): PgsEngine {
  return ENGINES[id];
}

export function getEngineBin(id: PgsEngineId): string {
  const config = getPgsEngineConfig();
  return id === 'mkvtool' ? config.mkvtoolBin : config.ass2bdnxmlBin;
}

/**
 * 每次调用都重新探测可执行文件，避免容器内换二进制或卸载引擎后仍返回陈旧能力。
 * 探测只跑 `version` / usage，不接触用户字幕。
 */
export async function detectCapabilities(): Promise<PgsCapabilities> {
  const config = getPgsEngineConfig();
  const [engines, fontScan] = await Promise.all([
    Promise.all(
      PGS_ENGINE_IDS.map(async (id) => {
        const engine = ENGINES[id];
        const enabled = config.enabledEngines === null || config.enabledEngines.includes(id);
        const base = {
          id,
          label: engine.label,
          supportedResolutions: engine.supportedResolutions,
          supportedFps: engine.supportedFps,
        };
        if (!enabled) {
          return {
            ...base,
            available: false,
            reasonCode: 'disabled' as const,
            reason: '已通过 PGS_ENABLED_ENGINES 禁用',
          };
        }
        const probe = await engine.probe(getEngineBin(id));
        return {
          ...base,
          available: probe.available,
          ...(probe.version ? { version: probe.version } : {}),
          ...(probe.reason ? { reason: probe.reason } : {}),
          ...(probe.reasonCode ? { reasonCode: probe.reasonCode } : {}),
          ...(probe.reasonDetail ? { reasonDetail: probe.reasonDetail } : {}),
        };
      }),
    ),
    // 字体扫描与引擎探测解耦：字体目录异常不能把正常/未安装的引擎误报为 exec_failed。
    getPgsFontCatalog().then(
      (catalog) => ({ ok: true as const, catalog }),
      (error: unknown) => {
        console.error(
          '[pgs] font catalog scan failed',
          error instanceof Error ? error.message : String(error),
        );
        return { ok: false as const };
      },
    ),
  ]);

  const defaultEngine =
    config.defaultEngine && engines.find((item) => item.id === config.defaultEngine)?.available
      ? config.defaultEngine
      : (engines.find((item) => item.available)?.id ?? null);

  const catalog = fontScan.ok ? fontScan.catalog : null;

  return {
    available: engines.some((item) => item.available),
    defaultEngine,
    engines,
    // 预检能力只取决于服务端能否解析 ASS 并比对字体池，与当前字体目录是否为空无关：
    // 目录为空时照样返回 matched:[] / missing:[...]，用户挂载字体后刷新即可。
    // 字体目录扫描本身失败时才降级为不可预检，且不影响上面的引擎探测结果。
    fontCheckAvailable: catalog !== null,
    fonts: catalog
      ? {
          builtinCount: catalog.counts.builtinCount,
          customCount: catalog.counts.customCount,
          totalCount: catalog.counts.totalCount,
        }
      : { builtinCount: 0, customCount: 0, totalCount: 0 },
    limits: getPgsLimits(),
  };
}

export async function renderWithEngine(
  id: PgsEngineId,
  request: EngineRenderRequest,
): Promise<EngineRenderResult> {
  return getEngine(id).render(request);
}
