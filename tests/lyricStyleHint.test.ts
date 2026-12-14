import { describe, expect, it } from 'vitest';
import {
  applyLyricHint,
  ASS_PRESETS,
  createDefaultAssConfig,
  DEFAULT_LYRIC_CONFIG,
  getLyricStyleHint,
} from '@/modules/ass-converter/presets';

describe('getLyricStyleHint 与主字幕联动约束', () => {
  it('384×288 与 DEFAULT_LYRIC_CONFIG 严格一致', () => {
    expect(getLyricStyleHint(288)).toEqual({
      zh: 20,
      other: 15,
      marginV: 22,
      marginL: 20,
      marginR: 20,
      gap: 6,
    });
    expect(getLyricStyleHint(288, ASS_PRESETS.default)).toEqual({
      zh: 20,
      other: 15,
      marginV: 22,
      marginL: 20,
      marginR: 20,
      gap: 6,
    });
    expect(createDefaultAssConfig('default').lyric).toEqual(DEFAULT_LYRIC_CONFIG);
  });

  it.each(['cinematic', 'large', 'box'] as const)(
    '%s 预设下歌词字号/边距不超过主字幕',
    (presetId) => {
      const config = createDefaultAssConfig(presetId);
      expect(config.lyric.zh.fontSize).toBeLessThanOrEqual(config.style.zh.fontSize);
      expect(config.lyric.other.fontSize).toBeLessThanOrEqual(config.style.other.fontSize);
      expect(config.lyric.position.marginV).toBeLessThanOrEqual(config.style.marginV);
      expect(config.lyric.position.marginL).toBeLessThanOrEqual(config.style.marginL);
      expect(config.lyric.position.marginR).toBeLessThanOrEqual(config.style.marginR);
    },
  );

  it('1080p 主字幕 28/20 时不再生成 40/30 的超大歌词', () => {
    const hint = getLyricStyleHint(1080, ASS_PRESETS.cinematic);
    expect(hint.zh).toBe(28);
    expect(hint.other).toBe(20);
    expect(hint.marginV).toBe(30);
  });

  it('applyLyricHint 保留用户已设置的字体、颜色与开关', () => {
    const lyric = {
      ...DEFAULT_LYRIC_CONFIG,
      enabled: false,
      zh: { ...DEFAULT_LYRIC_CONFIG.zh, font: 'Custom Zh', color: '#123456' },
      other: { ...DEFAULT_LYRIC_CONFIG.other, font: 'Custom Other' },
    };
    const next = applyLyricHint(lyric, ASS_PRESETS.large);
    expect(next.enabled).toBe(false);
    expect(next.zh.font).toBe('Custom Zh');
    expect(next.zh.color).toBe('#123456');
    expect(next.other.font).toBe('Custom Other');
    expect(next.zh.fontSize).toBeLessThanOrEqual(ASS_PRESETS.large.zh.fontSize);
  });
});
