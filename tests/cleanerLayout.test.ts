import { describe, expect, it } from 'vitest';
import {
  buildCleanerRulesMaxHeight,
  clampCleanerRulesHeight,
  CLEANER_FIXED_RESERVE_PX,
  FILE_LIST_MIN_PX,
  RULES_PANEL_MAX_PX,
  RULES_PANEL_MIN_PX,
} from '@/modules/cleaner/cleanerLayout';

describe('cleanerLayout', () => {
  it('keeps the rules panel within static bounds', () => {
    expect(clampCleanerRulesHeight(0, 0)).toBe(RULES_PANEL_MIN_PX);
    expect(clampCleanerRulesHeight(999, 0)).toBe(RULES_PANEL_MAX_PX);
    expect(clampCleanerRulesHeight(300, 0)).toBe(300);
  });

  it('reserves enough room for the file list on short laptop screens', () => {
    // 720p 屏幕左栏约 640px：必须把规则面板压到文件列表仍可显示的高度。
    const asideHeight = 640;
    const maxForShortScreen =
      asideHeight - CLEANER_FIXED_RESERVE_PX - FILE_LIST_MIN_PX;
    expect(clampCleanerRulesHeight(540, asideHeight)).toBe(maxForShortScreen);
    expect(clampCleanerRulesHeight(540, asideHeight)).toBeLessThan(RULES_PANEL_MAX_PX);

    // 任何情况下都不得低于最小高度，避免把手无法再拖动。
    expect(clampCleanerRulesHeight(540, asideHeight)).toBeGreaterThanOrEqual(
      RULES_PANEL_MIN_PX,
    );
  });

  it('allows the full 540px on tall screens', () => {
    expect(clampCleanerRulesHeight(540, 1400)).toBe(RULES_PANEL_MAX_PX);
  });

  it('caps the content height by both dragged value and viewport height', () => {
    expect(buildCleanerRulesMaxHeight(290)).toBe('min(290px, 38vh)');
    expect(buildCleanerRulesMaxHeight(Number.NaN)).toBe(
      `min(${RULES_PANEL_MIN_PX}px, 38vh)`,
    );
  });
});
