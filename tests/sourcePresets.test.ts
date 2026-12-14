import { describe, expect, it } from 'vitest';
import { exportAssFile, parseSRT } from '@/modules/ass-converter/assEngine';
import { createDefaultAssConfig, getRecommendedFontHint } from '@/modules/ass-converter/presets';
import {
  checkPlayResAspectMatch,
  clampSourceDimension,
  computePreviewLayout,
  computeSubtitleCoordHud,
  DEFAULT_PREVIEW_PREFERENCE,
  normalizePreviewPreference,
  PREVIEW_DEVICES,
  resolveEffectiveCanvas,
  resolveSourceDimensions,
  SOURCE_PRESETS,
} from '@/modules/ass-converter/previewDevices';

const FHD_239 = { width: 1920, height: 800 };
const FHD_235_818 = { width: 1920, height: 818 };
const UHD_239 = { width: 3840, height: 1608 };
const UHD_235 = { width: 3840, height: 1634 };

describe('source presets & custom dimensions', () => {
  it('exposes the six spec presets plus a default 16:9 1080p source', () => {
    expect(SOURCE_PRESETS.map((preset) => preset.id)).toEqual([
      'fhd-169',
      'fhd-239-800',
      'fhd-239-818',
      'uhd-169',
      'uhd-239-1608',
      'uhd-239-1634',
    ]);
    expect(SOURCE_PRESETS.map((preset) => [preset.width, preset.height])).toEqual([
      [1920, 1080],
      [1920, 800],
      [1920, 818],
      [3840, 2160],
      [3840, 1608],
      [3840, 1634],
    ]);
    expect(DEFAULT_PREVIEW_PREFERENCE.sourcePreset).toBe('fhd-169');
  });

  it('resolves preset and custom source dimensions with clamps and fallbacks', () => {
    expect(resolveSourceDimensions({ sourcePreset: 'fhd-239-800' })).toEqual({
      width: 1920,
      height: 800,
      aspect: 2.4,
      aspectLabel: '2.40:1',
    });
    expect(resolveSourceDimensions({ sourcePreset: 'uhd-239-1608' })).toMatchObject({
      width: 3840,
      height: 1608,
      aspectLabel: '2.39:1',
    });

    expect(clampSourceDimension(100, 320, 7680, 1920)).toBe(320);
    expect(clampSourceDimension(99999, 320, 7680, 1920)).toBe(7680);
    expect(clampSourceDimension(Number.NaN, 320, 7680, 1920)).toBe(1920);
    expect(clampSourceDimension(800.4, 180, 4320, 800)).toBe(800);

    const custom = resolveSourceDimensions({
      sourcePreset: 'custom',
      customSourceW: 100,
      customSourceH: 99999,
    });
    expect(custom.width).toBe(320);
    expect(custom.height).toBe(4320);

    const fallback = resolveSourceDimensions({
      sourcePreset: 'custom',
      customSourceW: Number.NaN,
      customSourceH: Number.NaN,
    });
    expect(fallback.width).toBe(1920);
    expect(fallback.height).toBe(800);
  });

  it('computes exact letterbox pixels for 2.39:1 / 2.35:1 sources on PC (1920x1080)', () => {
    expect(computePreviewLayout('pc', 'contain', FHD_239).bars).toMatchObject({
      topPx: 140,
      bottomPx: 140,
      leftPx: 0,
      rightPx: 0,
    });
    expect(computePreviewLayout('pc', 'contain', FHD_235_818).bars.topPx).toBe(131);
    expect(computePreviewLayout('pc', 'contain', UHD_239).bars.topPx).toBeCloseTo(138, 6);
    expect(computePreviewLayout('pc', 'contain', UHD_235).bars.topPx).toBeCloseTo(131.5, 6);

    const layout = computePreviewLayout('pc', 'contain', FHD_239);
    expect(layout.sourcePx).toEqual(FHD_239);
    expect(layout.sourceAspect).toBeCloseTo(2.4, 6);
    expect(layout.videoPxW).toBe(1920);
    expect(layout.videoPxH).toBe(800);
    expect(layout.blackBars.verticalPct).toBeCloseTo((140 / 1080) * 100, 6);
    expect(layout.bars.topPct).toBeCloseTo((140 / 1080) * 100, 6);
  });

  it('computes exact letterbox pixels for 2.39:1 / 2.35:1 sources on TV (3840x2160)', () => {
    expect(computePreviewLayout('tv', 'contain', FHD_239).bars.topPx).toBe(280);
    expect(computePreviewLayout('tv', 'contain', FHD_235_818).bars.topPx).toBe(262);
    expect(computePreviewLayout('tv', 'contain', UHD_239).bars.topPx).toBeCloseTo(276, 6);
    expect(computePreviewLayout('tv', 'contain', UHD_235).bars.topPx).toBe(263);
    expect(computePreviewLayout('tv', 'contain', UHD_239).videoPxH).toBeCloseTo(1608, 6);
  });

  it('keeps the 16:9 default byte-for-byte compatible with the old layout', () => {
    const legacy = computePreviewLayout('pc');
    expect(legacy.videoPx).toEqual({ width: 1920, height: 1080 });
    expect(legacy.videoPxH).toBe(1080);
    expect(legacy.bars).toMatchObject({ topPx: 0, bottomPx: 0, leftPx: 0, rightPx: 0 });
    expect(legacy.visibleRectPct).toEqual({ x0: 0, y0: 0, x1: 100, y1: 100 });
  });

  it('warns on 16:9 vs 2.39:1 mismatch and passes matching ratios', () => {
    const mismatch = checkPlayResAspectMatch(1920, 1080, 1920, 800);
    expect(mismatch.matched).toBe(false);
    expect(mismatch.ratioDiff).toBeCloseTo(0.2593, 3);
    expect(mismatch.sourceAspectLabel).toBe('2.40:1');
    expect(mismatch.playResAspectLabel).toBe('16:9');

    expect(checkPlayResAspectMatch(1920, 800, 1920, 800)).toMatchObject({
      matched: true,
      ratioDiff: 0,
    });
    expect(checkPlayResAspectMatch(3840, 1608, 1920, 800).matched).toBe(true);
    expect(checkPlayResAspectMatch(0, 0, 1920, 800)).toMatchObject({
      matched: false,
      sourceAspectLabel: '未知',
    });
  });
});

describe('getRecommendedFontHint', () => {
  it('keeps the original five 16:9 hints untouched and adds 2.39:1 entries', () => {
    expect(getRecommendedFontHint(384, 288)).toEqual({ zh: 20, other: 15 });
    expect(getRecommendedFontHint(1280, 720)).toEqual({ zh: 42, other: 32 });
    expect(getRecommendedFontHint(1920, 1080)).toEqual({ zh: 64, other: 48 });
    expect(getRecommendedFontHint(2560, 1440)).toEqual({ zh: 86, other: 64 });
    expect(getRecommendedFontHint(3840, 2160)).toEqual({ zh: 128, other: 96 });

    expect(getRecommendedFontHint(1920, 800)).toEqual({ zh: 48, other: 36 });
    expect(getRecommendedFontHint(1920, 818)).toEqual({ zh: 49, other: 37 });
    expect(getRecommendedFontHint(3840, 1608)).toEqual({ zh: 96, other: 72 });
    expect(getRecommendedFontHint(3840, 1634)).toEqual({ zh: 97, other: 73 });
  });

  it('interpolates smooth hints for arbitrary custom heights', () => {
    expect(getRecommendedFontHint(1920, 804)).toEqual({ zh: 48, other: 36 });
    expect(getRecommendedFontHint(1920, 600)).toEqual({ zh: 36, other: 27 });
    expect(getRecommendedFontHint(9999, 1080)).toEqual({ zh: 64, other: 48 });
    expect(getRecommendedFontHint(1920, Number.NaN)).toEqual({ zh: 64, other: 48 });
  });
});

describe('computeSubtitleCoordHud', () => {
  const style = {
    resX: 1920,
    resY: 800,
    align: 2,
    marginL: 20,
    marginR: 20,
    marginV: 36,
    gap: 8,
    zhFontSize: 40,
    otherFontSize: 30,
  };

  it('maps measured DOM rects into PlayRes and source pixel coordinates', () => {
    const hud = computeSubtitleCoordHud({
      style,
      sourceDim: FHD_239,
      layout: computePreviewLayout('pc', 'contain', FHD_239),
      measured: {
        video: { left: 0, top: 0, width: 1920, height: 800 },
        block: { left: 100, top: 600, width: 400, height: 80 },
      },
    });

    expect(hud.playRes).toMatchObject({
      x: 100,
      y: 600,
      width: 400,
      height: 80,
      marginL: 20,
      marginR: 20,
      marginV: 36,
      align: 2,
    });
    expect(hud.source.bottomGapPx).toBe(120);
    expect(hud.source.topGapPx).toBe(600);
    expect(hud.source.inPicture).toBe(true);
    expect(hud.screen).toMatchObject({
      topBarPx: 140,
      bottomBarPx: 140,
      leftBarPx: 0,
      rightBarPx: 0,
      hasLetterbox: true,
    });
  });

  it('estimates an unmeasured bottom-centered block from margins', () => {
    const hud = computeSubtitleCoordHud({ style, sourceDim: FHD_239 });
    // 40*1.3 + 30*1.3 + 8 = 99
    expect(hud.playRes.height).toBeCloseTo(99, 5);
    expect(hud.playRes.x).toBe(20);
    expect(hud.playRes.y).toBeCloseTo(665, 5);
    expect(hud.source.bottomGapPx).toBeCloseTo(36, 5);
  });

  it('flags subtitles pushed outside the source picture', () => {
    const hud = computeSubtitleCoordHud({
      style,
      sourceDim: FHD_239,
      measured: {
        video: { left: 0, top: 0, width: 1920, height: 800 },
        block: { left: 100, top: 750, width: 400, height: 80 },
      },
    });
    expect(hud.source.bottomGapPx).toBeLessThan(0);
    expect(hud.source.inPicture).toBe(false);
  });

  it('flags subtitles above the top edge without clamping the gap to zero', () => {
    const hud = computeSubtitleCoordHud({
      style,
      sourceDim: FHD_239,
      measured: {
        video: { left: 0, top: 0, width: 1920, height: 800 },
        block: { left: 100, top: -20, width: 400, height: 80 },
      },
    });
    expect(hud.source.topGapPx).toBeLessThan(0);
    expect(hud.source.inPicture).toBe(false);
  });

  it('flags horizontal overflow on either side of the picture', () => {
    const left = computeSubtitleCoordHud({
      style,
      sourceDim: FHD_239,
      measured: {
        video: { left: 0, top: 0, width: 1920, height: 800 },
        block: { left: -30, top: 600, width: 400, height: 80 },
      },
    });
    expect(left.source.inPicture).toBe(false);
    expect(left.playRes.x).toBe(0);

    const right = computeSubtitleCoordHud({
      style,
      sourceDim: FHD_239,
      measured: {
        video: { left: 0, top: 0, width: 1920, height: 800 },
        block: { left: 1800, top: 600, width: 400, height: 80 },
      },
    });
    expect(right.source.inPicture).toBe(false);
  });
});

describe('subtitle canvas mode (picture vs letterbox)', () => {
  const layout = computePreviewLayout('tv', 'contain', { width: 3840, height: 1600 });
  // 仅中文一行：160 / 1.3 让估算高度恰为 160px。
  const letterboxStyle = (marginV: number, zhFontSize = 160 / 1.3) => ({
    resX: 3840,
    resY: 2160,
    align: 2,
    marginL: 0,
    marginR: 0,
    marginV,
    gap: 0,
    zhFontSize,
    otherFontSize: 0,
  });

  it('resolves the effective canvas for picture and letterbox modes', () => {
    expect(resolveEffectiveCanvas(layout, 'picture')).toEqual({
      width: 3840,
      height: 1600,
      aspect: 3840 / 1600,
      mode: 'picture',
    });
    expect(resolveEffectiveCanvas(layout, 'letterbox')).toEqual({
      width: 3840,
      height: 2160,
      aspect: 3840 / 2160,
      mode: 'letterbox',
    });
  });

  it('treats a 280px bottom-bar subtitle as in-canvas but outside the picture', () => {
    const hud = computeSubtitleCoordHud({
      style: letterboxStyle(60),
      sourceDim: { width: 3840, height: 1600 },
      layout,
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(hud.screen.bottomBarPx).toBe(280);
    expect(hud.placement).toBe('bottom-bar');
    expect(hud.inCanvas).toBe(true);
    expect(hud.source.inPicture).toBe(false);
    expect(hud.screen.canvasH).toBe(2160);
    expect(hud.screen.bottomGapPx).toBeCloseTo(60, 5);
  });

  it('marks marginV=240 as straddling the picture bottom edge', () => {
    const hud = computeSubtitleCoordHud({
      style: letterboxStyle(240),
      sourceDim: { width: 3840, height: 1600 },
      layout,
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(hud.placement).toBe('straddle');
    expect(hud.inCanvas).toBe(true);
    expect(hud.source.inPicture).toBe(false);
  });

  it('marks marginV=320 as fully inside the picture', () => {
    const hud = computeSubtitleCoordHud({
      style: letterboxStyle(320),
      sourceDim: { width: 3840, height: 1600 },
      layout,
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(hud.placement).toBe('in-picture');
    expect(hud.inCanvas).toBe(true);
    expect(hud.source.inPicture).toBe(true);
  });

  it('flags subtitles pushed outside the device screen canvas', () => {
    const hud = computeSubtitleCoordHud({
      style: letterboxStyle(60, 3000),
      sourceDim: { width: 3840, height: 1600 },
      layout,
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(hud.placement).toBe('out-of-canvas');
    expect(hud.inCanvas).toBe(false);
  });

  it('keeps picture-mode semantics unchanged when canvasMode is omitted', () => {
    const hud = computeSubtitleCoordHud({
      style: { ...letterboxStyle(60), resX: 1920, resY: 800, marginV: 36 },
      sourceDim: FHD_239,
    });
    expect(hud.placement).toBe('in-picture');
    expect(hud.inCanvas).toBe(true);
    expect(hud.source.inPicture).toBe(true);
  });

  it('does not misreport phone cover subtitles as out-of-canvas (letterbox)', () => {
    const source = { width: 1920, height: 1080 };
    const style = {
      resX: 2340,
      resY: 1080,
      align: 2,
      marginL: 0,
      marginR: 0,
      marginV: 0,
      gap: 0,
      zhFontSize: 0,
      otherFontSize: 0,
    };

    // 手机横屏 cover：视频框高度溢出屏幕，旧公式会把底部字幕错判为 out-of-canvas。
    const land = computePreviewLayout('phone-land', 'cover', source);
    const landOverflowY = (land.videoPx.height - land.screenPx[1]) / 2;
    const landHud = computeSubtitleCoordHud({
      style,
      sourceDim: source,
      layout: land,
      measured: {
        video: {
          left: 0,
          top: -landOverflowY,
          width: land.videoPx.width,
          height: land.videoPx.height,
        },
        block: { left: 170, top: 980, width: 2000, height: 100 },
      },
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(landHud.inCanvas).toBe(true);
    expect(landHud.placement).toBe('in-picture');

    // 手机竖屏 cover：视频框宽度溢出屏幕，同样不能误报。
    const port = computePreviewLayout('phone-port', 'cover', source);
    const portOverflowX = (port.videoPx.width - port.screenPx[0]) / 2;
    const portStyle = { ...style, resX: 1080, resY: 1920 };
    const portHud = computeSubtitleCoordHud({
      style: portStyle,
      sourceDim: source,
      layout: port,
      measured: {
        video: {
          left: -portOverflowX,
          top: 0,
          width: port.videoPx.width,
          height: port.videoPx.height,
        },
        block: { left: 880, top: 1000, width: 200, height: 100 },
      },
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(portHud.inCanvas).toBe(true);
    expect(portHud.placement).toBe('in-picture');
  });

  it('reports source dimensions as canvas width/height in picture mode', () => {
    const source = { width: 3840, height: 1600 };
    const layout = computePreviewLayout('phone-land', 'cover', source);
    const hud = computeSubtitleCoordHud({
      style: letterboxStyle(60),
      sourceDim: source,
      layout,
      lines: { zh: true, other: false },
    });
    expect(hud.screen.canvasW).toBe(3840);
    expect(hud.screen.canvasH).toBe(1600);

    const letterboxHud = computeSubtitleCoordHud({
      style: letterboxStyle(60),
      sourceDim: source,
      layout,
      lines: { zh: true, other: false },
      canvasMode: 'letterbox',
    });
    expect(letterboxHud.screen.canvasW).toBe(2340);
    expect(letterboxHud.screen.canvasH).toBe(1080);
  });
});

describe('preview preference backward compatibility & decoupling', () => {
  it('fills source fields for legacy persisted preferences', () => {
    expect(normalizePreviewPreference({ device: 'tv', fit: 'contain', safe: true })).toEqual({
      device: 'tv',
      fit: 'contain',
      safe: true,
      sourcePreset: 'fhd-169',
      customSourceW: 1920,
      customSourceH: 800,
      showCoords: true,
      canvasMode: 'picture',
    });
  });

  it('clamps dirty custom source fields from storage', () => {
    expect(
      normalizePreviewPreference({
        device: 'pc',
        sourcePreset: 'custom',
        customSourceW: -20,
        customSourceH: 99999,
        showCoords: 'yes',
      }),
    ).toMatchObject({
      sourcePreset: 'custom',
      customSourceW: 320,
      customSourceH: 4320,
      showCoords: true,
    });
  });

  it('never changes exported ASS bytes or PlayRes when switching device/source', () => {
    const cues = parseSRT(`1
00:00:01,000 --> 00:00:03,000
你好
Hello
`);
    const config = createDefaultAssConfig('cinematic');
    const snapshot = structuredClone(config);
    const before = exportAssFile({ name: 'sample.srt', cues }, config);

    for (const source of [
      ...SOURCE_PRESETS.map((preset) => ({ width: preset.width, height: preset.height })),
      { width: 1920, height: 804 },
    ]) {
      for (const device of PREVIEW_DEVICES) {
        computePreviewLayout(device.id, 'contain', source);
      }
    }

    const after = exportAssFile({ name: 'sample.srt', cues }, config);
    expect(after).toBe(before);
    expect(config).toEqual(snapshot);
    expect(config.style.resX).toBe(1920);
    expect(config.style.resY).toBe(1080);
    expect(before).toContain('PlayResX: 1920');
  });
});
