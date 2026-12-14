'use client';

import type { PgsAvailableFont, PgsCapabilities, PgsEngineId, PgsFps, PgsResolution } from '../lib/api';
import { PGS_FPS_OPTIONS, PGS_RESOLUTION_OPTIONS, resolutionLabel } from '../lib/format';

interface RenderParamsPanelProps {
  capabilities: PgsCapabilities | null;
  disabled: boolean;
  engine: PgsEngineId | null;
  onEngineChange: (engine: PgsEngineId) => void;
  supportedResolutions: PgsResolution[];
  supportedFps: PgsFps[];
  resolution: PgsResolution;
  onResolutionChange: (resolution: PgsResolution) => void;
  fps: PgsFps;
  onFpsChange: (fps: PgsFps) => void;
  playRes: { x: number; y: number } | null;
  fallbackFont: string;
  availableFonts: PgsAvailableFont[];
  onGoFallback: () => void;
}

export function RenderParamsPanel({
  capabilities,
  disabled,
  engine,
  onEngineChange,
  supportedResolutions,
  supportedFps,
  resolution,
  onResolutionChange,
  fps,
  onFpsChange,
  playRes,
  fallbackFont,
  availableFonts,
  onGoFallback,
}: RenderParamsPanelProps) {
  const playResMismatch =
    playRes !== null && `${playRes.x}x${playRes.y}` !== resolution;

  return (
    <section aria-labelledby="pgs-params-heading" className="mt-5">
      <h2 id="pgs-params-heading" className="text-[0.875rem] font-semibold text-fg compact:hidden">
        渲染参数
      </h2>

      <fieldset disabled={disabled} className="mt-2 min-w-0 border-0 p-0 disabled:opacity-55">
        <legend className="sr-only">渲染参数</legend>

        <div>
          <span className="mb-1 block text-[0.75rem] text-fg-dim">渲染引擎</span>
          <div
            role="group"
            aria-label="渲染引擎"
            className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-bg p-1"
          >
            {(capabilities?.engines ?? []).map((item) => {
              const selected = engine === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={!item.available}
                  title={item.available ? item.label : item.reason ?? `${item.id} 不可用`}
                  onClick={() => onEngineChange(item.id)}
                  className={[
                    'rounded-md px-2 py-1 font-mono text-[0.75rem] transition-colors',
                    selected
                      ? 'bg-accent font-semibold text-accent-ink'
                      : 'text-fg-dim enabled:hover:bg-elevated enabled:hover:text-fg',
                    !item.available ? 'cursor-not-allowed line-through opacity-45' : '',
                  ].join(' ')}
                >
                  {item.id}
                </button>
              );
            })}
            {(capabilities?.engines ?? []).length === 0 && (
              <span className="col-span-2 px-2 py-1 text-[0.75rem] text-fg-faint">暂无引擎</span>
            )}
          </div>
        </div>

        <div className="mt-3">
          <span className="mb-1 block text-[0.75rem] text-fg-dim">分辨率</span>
          <div role="group" aria-label="分辨率" className="grid gap-1">
            {PGS_RESOLUTION_OPTIONS.map((option) => {
              const selected = resolution === option.value;
              const supported = supportedResolutions.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  disabled={!supported}
                  onClick={() => onResolutionChange(option.value)}
                  className={[
                    'flex items-center justify-between rounded-md border px-2.5 py-1.5 text-[0.75rem] transition-colors',
                    selected
                      ? 'border-accent/70 bg-accent-dim/70 font-semibold text-accent'
                      : 'border-line-soft bg-bg text-fg-dim enabled:hover:border-line enabled:hover:text-fg',
                    !supported ? 'cursor-not-allowed opacity-40' : '',
                  ].join(' ')}
                >
                  <span>{option.label}</span>
                  {!supported && <span className="text-[0.68rem]">不支持</span>}
                </button>
              );
            })}
          </div>
          {playResMismatch && playRes && (
            <p className="mt-1.5 rounded-md border border-accent/30 bg-accent-dim/35 px-2 py-1.5 text-[0.7rem] leading-relaxed text-accent-soft">
              ASS PlayRes 为 {playRes.x} × {playRes.y}，与所选 {resolutionLabel(resolution)}{' '}
              不一致。渲染会按目标画幅重排，建议第 3 步导出同尺寸。
            </p>
          )}
        </div>

        <div className="mt-3">
          <span className="mb-1 block text-[0.75rem] text-fg-dim">帧率</span>
          <div role="group" aria-label="帧率" className="grid grid-cols-4 gap-1">
            {PGS_FPS_OPTIONS.map((option) => {
              const selected = fps === option;
              const supported = supportedFps.includes(option);
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={selected}
                  disabled={!supported}
                  onClick={() => onFpsChange(option)}
                  title={supported ? `${option} fps` : `${option} fps 当前引擎不支持`}
                  className={[
                    'rounded-md border px-1 py-1 font-mono text-[0.72rem] transition-colors',
                    selected
                      ? 'border-accent/70 bg-accent-dim/70 font-semibold text-accent'
                      : 'border-line-soft bg-bg text-fg-dim enabled:hover:border-line enabled:hover:text-fg',
                    !supported ? 'cursor-not-allowed opacity-35 line-through' : '',
                  ].join(' ')}
                >
                  {option}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.75rem] text-fg-dim">缺失字体回退</span>
            <button
              type="button"
              onClick={onGoFallback}
              className="rounded px-1 text-[0.72rem] font-medium text-accent transition-colors hover:text-accent-hover"
            >
              去设置 ↓
            </button>
          </div>
          <div className="mt-1 truncate rounded-md border border-line-soft bg-bg px-2.5 py-1.5 font-mono text-[0.75rem] text-fg">
            {fallbackFont || <span className="text-fg-faint">未选择（缺失字体会渲染失败）</span>}
          </div>
          <p className="mt-1 text-[0.68rem] leading-relaxed text-fg-faint">
            可用字体 {availableFonts.length} 个；回退字体仅替换缺失项，已命中样式保持原样。
          </p>
        </div>
      </fieldset>
    </section>
  );
}
