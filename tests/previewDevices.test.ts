import { describe, expect, it } from 'vitest';
import { exportAssFile, parseSRT } from '@/modules/ass-converter/assEngine';
import { createDefaultAssConfig } from '@/modules/ass-converter/presets';
import {
  classifyFontRatio,
  computeFontMetrics,
  computePreviewLayout,
  computePreviewScale,
  computeSubtitleCoordHud,
  computeSubtitleVerticalSpacing,
  DEFAULT_PREVIEW_PREFERENCE,
  getPreviewDevice,
  getSafeAreaInsets,
  loadPreviewPreference,
  normalizePreviewPreference,
  PREVIEW_DEVICES,
  PREVIEW_PREF_STORAGE_KEY,
  PreviewStorageLike,
  resolveClipWarningHint,
  resolveEffectiveCanvas,
  resolveSafeArea,
  savePreviewPreference,
  scaleBorderAndShadow,
  scaleOutline,
  scaleShadow,
  supportsFitToggle,
} from '@/modules/ass-converter/previewDevices';

function createStorage(initial?: Record<string, string>): PreviewStorageLike & {
  read(key: string): string | null;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    read: (key) => map.get(key) ?? null,
  };
}

describe('previewDevices', () => {
  it('exposes exactly the four spec devices with PC as the default', () => {
    expect(PREVIEW_DEVICES.map((d) => d.id)).toEqual(['pc', 'tv', 'phone-land', 'phone-port']);
    expect(DEFAULT_PREVIEW_PREFERENCE.device).toBe('pc');
    expect(supportsFitToggle('pc')).toBe(false);
    expect(supportsFitToggle('tv')).toBe(false);
    expect(supportsFitToggle('phone-land')).toBe(true);
    expect(supportsFitToggle('phone-port')).toBe(true);
  });

  it('lays out PC as a full 16:9 1920x1080 frame', () => {
    const layout = computePreviewLayout('pc');
    expect(layout.screenAspect).toBeCloseTo(16 / 9, 5);
    expect(layout.videoBox.widthPct).toBeCloseTo(100, 5);
    expect(layout.videoBox.heightPct).toBeCloseTo(100, 5);
    expect(layout.videoPxH).toBe(1080);
    expect(layout.cropped).toBe(false);
    expect(layout.blackBars.horizontalPct).toBeCloseTo(0, 5);
    expect(layout.blackBars.verticalPct).toBeCloseTo(0, 5);
    expect(layout.visibleRectPct).toEqual({ x0: 0, y0: 0, x1: 100, y1: 100 });
  });

  it('simulates TV as 4K (2160px video height) so unscaled borders look thinner', () => {
    const layout = computePreviewLayout('tv');
    expect(layout.videoPxH).toBe(2160);
    expect(layout.videoBox.widthPct).toBeCloseTo(100, 5);
    expect(layout.videoBox.heightPct).toBeCloseTo(100, 5);
    expect(layout.blackBars.horizontalPct).toBeCloseTo(0, 5);

    const insets = getSafeAreaInsets(getPreviewDevice('tv'));
    expect(insets.actionInsetPct).toBeCloseTo(3.5, 5);
    expect(insets.titleInsetPct).toBeCloseTo(5, 5);
  });

  it('contains the 16:9 video inside the 19.5:9 phone landscape screen with side bars', () => {
    const layout = computePreviewLayout('phone-land', 'contain');
    expect(layout.videoPx.width).toBeCloseTo(1920, 5);
    expect(layout.videoPxH).toBeCloseTo(1080, 5);
    expect(layout.videoBox.widthPct).toBeCloseTo((1920 / 2340) * 100, 5);
    expect(layout.videoBox.heightPct).toBeCloseTo(100, 5);
    expect(layout.blackBars.horizontalPct).toBeCloseTo(8.974, 2);
    expect(layout.blackBars.verticalPct).toBeCloseTo(0, 5);
    expect(layout.cropped).toBe(false);
  });

  it('crops 8.97% off the top and bottom in phone landscape fill mode', () => {
    const layout = computePreviewLayout('phone-land', 'cover');
    expect(layout.cropped).toBe(true);
    expect(layout.videoBox.widthPct).toBeCloseTo(100, 5);
    expect(layout.videoBox.heightPct).toBeCloseTo((1316.25 / 1080) * 100, 5);
    expect(layout.cropBands.topPct).toBeCloseTo(10.94, 2);
    expect(layout.cropBands.bottomPct).toBeCloseTo(10.94, 2);
    expect(layout.cropBands.leftPct).toBeCloseTo(0, 5);
    expect(layout.cropBands.rightPct).toBeCloseTo(0, 5);
    // visibleRect / 设计规范里的 8.97% 是相对「视频框」的裁切比例，cropBands 是相对「屏幕」的遮罩尺寸。
    expect(layout.visibleRectPct.y0).toBeCloseTo(8.97, 2);
    expect(layout.visibleRectPct.y1).toBeCloseTo(91.03, 2);
    expect(layout.visibleRectPct.x0).toBeCloseTo(0, 5);
  });

  it('letterboxes the 16:9 video inside the 9:16 portrait screen', () => {
    const layout = computePreviewLayout('phone-port', 'contain');
    expect(layout.videoPx.width).toBeCloseTo(1080, 5);
    expect(layout.videoPxH).toBeCloseTo(607.5, 5);
    expect(layout.videoBox.widthPct).toBeCloseTo(100, 5);
    expect(layout.videoBox.heightPct).toBeCloseTo(31.640625, 4);
    expect(layout.blackBars.verticalPct).toBeCloseTo(34.1796875, 4);
    expect(layout.cropped).toBe(false);
  });

  it('keeps only a centered 31.64% window in phone portrait fill mode', () => {
    const layout = computePreviewLayout('phone-port', 'cover');
    expect(layout.cropped).toBe(true);
    expect(layout.videoBox.heightPct).toBeCloseTo(100, 5);
    expect(layout.videoBox.widthPct).toBeCloseTo((3413.333333 / 1080) * 100, 3);
    expect(layout.visibleRectPct.x0).toBeCloseTo(34.18, 2);
    expect(layout.visibleRectPct.x1).toBeCloseTo(65.82, 2);
    expect(layout.visibleRectPct.y0).toBeCloseTo(0, 5);
    expect(layout.cropBands.leftPct).toBeCloseTo(108.02, 2);
    expect(layout.cropBands.rightPct).toBeCloseTo(108.02, 2);
  });

  it('ignores fill mode for PC / TV because they are fixed 16:9 screens', () => {
    expect(computePreviewLayout('pc', 'cover').fit).toBe('contain');
    expect(computePreviewLayout('tv', 'cover').fit).toBe('contain');
    expect(computePreviewLayout('pc', 'cover').videoBox.heightPct).toBeCloseTo(100, 5);
  });

  it('scales preview borders by the real video pixel ratio, not raw CSS pixels', () => {
    // 400px 预览 / 1080p 视频 => 0.37；旧实现直接用 2px，放大了约 2.7 倍。
    const scale = computePreviewScale(400, 1080);
    expect(scale).toBeCloseTo(400 / 1080, 6);

    const scaled = scaleBorderAndShadow(2, 1, scale);
    expect(scaled.outlineWidth).toBeCloseTo(0.7407, 4);
    expect(scaled.shadow).toBeCloseTo(0.3704, 4);
    expect(scaled.outlineWidth).toBeLessThan(2);

    // TV 4K 下同样字号描边更细，这是真实播放效果。
    expect(scaleBorderAndShadow(2, 1, computePreviewScale(400, 2160)).outlineWidth).toBeLessThan(
      scaled.outlineWidth,
    );
  });

  it('keeps zero outlines at zero and clamps visible outlines to at least 0.5px', () => {
    expect(scaleOutline(0, 0.37)).toBe(0);
    expect(scaleShadow(0, 0.37)).toBe(0);
    expect(scaleOutline(2, 0.01)).toBe(0.5);
    expect(scaleShadow(1, 0.37)).toBeCloseTo(0.37, 6);
    // 非法 scale 回退 1，避免 NaN 渗入样式。
    expect(scaleOutline(2, Number.NaN)).toBe(2);
    expect(scaleShadow(1, 0)).toBe(1);
  });

  it('computes font ratio and 1080p equivalent pixels', () => {
    const zh = computeFontMetrics(20, 288);
    expect(zh.ratioPct).toBeCloseTo(6.9444, 3);
    expect(zh.approxPx1080).toBeCloseTo(75, 4);

    expect(computeFontMetrics(15, 288).approxPx1080).toBeCloseTo(56.25, 4);
    expect(computeFontMetrics(20, 0)).toEqual({ ratioPct: 0, approxPx1080: 0 });
  });

  it('classifies font ratios against the selected device hint', () => {
    expect(classifyFontRatio('pc', 5.5)).toBe('ok');
    expect(classifyFontRatio('pc', 2)).toBe('small');
    expect(classifyFontRatio('pc', 9)).toBe('large');
    // 默认样式 20/288 ≈ 6.9%，高于 PC 经验上限 6%，会提示「偏大」。
    expect(classifyFontRatio('pc', 6.94)).toBe('large');
    expect(classifyFontRatio('tv', 5)).toBe('ok');
    expect(classifyFontRatio('phone-port', 4.9)).toBe('small');
  });

  it('falls back to PC when storage is unavailable (SSR) or empty', () => {
    expect(loadPreviewPreference(null)).toEqual(DEFAULT_PREVIEW_PREFERENCE);
    expect(loadPreviewPreference(createStorage())).toEqual(DEFAULT_PREVIEW_PREFERENCE);
  });

  it('falls back to PC on corrupt or partially invalid stored data', () => {
    expect(loadPreviewPreference(createStorage({ [PREVIEW_PREF_STORAGE_KEY]: '{not json' }))).toEqual(
      DEFAULT_PREVIEW_PREFERENCE,
    );

    const invalidDevice = createStorage({
      [PREVIEW_PREF_STORAGE_KEY]: JSON.stringify({
        device: 'projector',
        fit: 'cover',
        safe: 'yes',
      }),
    });
    expect(loadPreviewPreference(invalidDevice)).toEqual({
      device: 'pc',
      fit: 'contain',
      safe: null,
      sourcePreset: 'fhd-169',
      customSourceW: 1920,
      customSourceH: 800,
      showCoords: true,
      canvasMode: 'picture',
    });

    // PC 不支持裁切，脏 fit 归一为 contain。
    expect(
      normalizePreviewPreference({ device: 'pc', fit: 'cover', safe: true }),
    ).toEqual({
      device: 'pc',
      fit: 'contain',
      safe: true,
      sourcePreset: 'fhd-169',
      customSourceW: 1920,
      customSourceH: 800,
      showCoords: true,
      canvasMode: 'picture',
    });
  });

  it('round-trips a valid preference and defaults safe area to TV only', () => {
    const storage = createStorage();
    savePreviewPreference({ device: 'phone-port', fit: 'cover', safe: false, sourcePreset: 'uhd-169', customSourceW: 1920, customSourceH: 800, showCoords: false, canvasMode: 'letterbox' }, storage);
    expect(loadPreviewPreference(storage)).toEqual({
      device: 'phone-port',
      fit: 'cover',
      safe: false,
      sourcePreset: 'uhd-169',
      customSourceW: 1920,
      customSourceH: 800,
      showCoords: false,
      canvasMode: 'letterbox',
    });

    expect(resolveSafeArea({ device: 'tv', fit: 'contain', safe: null })).toBe(true);
    expect(resolveSafeArea({ device: 'pc', fit: 'contain', safe: null })).toBe(false);
    expect(resolveSafeArea({ device: 'tv', fit: 'contain', safe: false })).toBe(false);
    expect(resolveSafeArea({ device: 'pc', fit: 'contain', safe: true })).toBe(true);
  });

  it('never touches exported ASS bytes or PlayRes when switching devices', () => {
    const cues = parseSRT(`1
00:00:01,000 --> 00:00:03,000
你好
Hello

2
00:00:04,000 --> 00:00:06,000
♪ 歌词
`);
    const config = createDefaultAssConfig('cinematic');
    const snapshot = structuredClone(config);
    const before = exportAssFile({ name: 'sample.srt', cues }, config);

    for (const device of PREVIEW_DEVICES) {
      for (const fit of ['contain', 'cover'] as const) {
        computePreviewLayout(device.id, fit);
        getSafeAreaInsets(device);
        computePreviewScale(300, getPreviewDevice(device.id).screenPx[1]);
      }
    }

    const after = exportAssFile({ name: 'sample.srt', cues }, config);
    expect(after).toBe(before);
    expect(config).toEqual(snapshot);
    expect(config.style.resX).toBe(1920);
    expect(config.style.resY).toBe(1080);
    expect(before).toContain('PlayResX: 1920');
    expect(before).toContain('PlayResY: 1080');
    expect(before).toContain('ScaledBorderAndShadow: no');
    expect(before.startsWith('\uFEFF')).toBe(true);
    expect(before).toContain('\r\n');
  });

  it('converts MarginV / gap to real preview pixels instead of width-based percentages', () => {
    // 288px 视频、MarginV=24、gap=8：以视频高度为基准 1:1 缩放。
    expect(computeSubtitleVerticalSpacing(24, 8, 288, 288)).toEqual({
      paddingPx: 24,
      gapPx: 8,
    });

    // 预览框被缩放到 500px：垂直边距按 500/288 放大，而不是按宽度百分比。
    const scaled = computeSubtitleVerticalSpacing(24, 8, 288, 500);
    expect(scaled.paddingPx).toBeCloseTo((24 / 288) * 500, 6);
    expect(scaled.gapPx).toBeCloseTo((8 / 288) * 500, 6);

    // MarginV=0 必须为 0，否则安全区越界告警会被硬编码 5% inset 掩盖。
    expect(computeSubtitleVerticalSpacing(0, 0, 288, 500)).toEqual({ paddingPx: 0, gapPx: 0 });

    // 未测到高度时回退 PlayRes 高度；非法值不产生 NaN。
    expect(computeSubtitleVerticalSpacing(12, 4, 288, 0)).toEqual({ paddingPx: 12, gapPx: 4 });
    expect(computeSubtitleVerticalSpacing(Number.NaN, -1, 0, 0)).toEqual({
      paddingPx: 0,
      gapPx: 0,
    });
  });

  it('normalizes legacy preferences without canvasMode to picture', () => {
    expect(normalizePreviewPreference({ device: 'tv', fit: 'contain', safe: null })).toMatchObject({
      canvasMode: 'picture',
    });
    expect(normalizePreviewPreference({ device: 'tv', canvasMode: 'bogus' })).toMatchObject({
      canvasMode: 'picture',
    });
    expect(normalizePreviewPreference({ device: 'tv', canvasMode: 'letterbox' })).toMatchObject({
      canvasMode: 'letterbox',
    });
  });

  it('never changes exported ASS bytes or PlayRes when switching canvasMode', () => {
    const cues = parseSRT(`1
00:00:01,000 --> 00:00:03,000
你好
Hello
`);
    const config = createDefaultAssConfig('cinematic');
    const snapshot = structuredClone(config);
    const before = exportAssFile({ name: 'sample.srt', cues }, config);
    const layout = computePreviewLayout('tv', 'contain', { width: 3840, height: 1600 });

    const picture = resolveEffectiveCanvas(layout, 'picture');
    const letterbox = resolveEffectiveCanvas(layout, 'letterbox');
    expect([picture.width, picture.height]).toEqual([3840, 1600]);
    expect([letterbox.width, letterbox.height]).toEqual([3840, 2160]);

    computeSubtitleCoordHud({
      style: {
        resX: config.style.resX,
        resY: config.style.resY,
        align: 2,
        marginL: 20,
        marginR: 20,
        marginV: 60,
        gap: 8,
        zhFontSize: 64,
        otherFontSize: 48,
      },
      sourceDim: { width: 3840, height: 1600 },
      layout,
      canvasMode: 'letterbox',
    });

    const after = exportAssFile({ name: 'sample.srt', cues }, config);
    expect(after).toBe(before);
    expect(config).toEqual(snapshot);
    expect(config.style.resX).toBe(1920);
    expect(config.style.resY).toBe(1080);
  });

  it('only suggests switching fit when the device actually supports cover cropping', () => {
    expect(resolveClipWarningHint(true)).toContain('切换「适应」');
    expect(resolveClipWarningHint(false)).not.toContain('切换「适应」');
    expect(resolveClipWarningHint(false)).toContain('调整边距');
  });
});
