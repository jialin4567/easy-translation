/**
 * 清理页左栏布局的纯计算：便于单测，也避免组件内散落魔法数字。
 *
 * 左栏除文件列表外的固定区（文件头、预设、1C 开关、规则面板头部）约占 248px，
 * 文件列表至少保留 104px，规则面板高度在 160–540px 之间。
 */
export const RULES_PANEL_MIN_PX = 160;
export const RULES_PANEL_MAX_PX = 540;
export const FILE_LIST_MIN_PX = 104;
export const CLEANER_FIXED_RESERVE_PX = 248;

/**
 * 按左栏实测高度动态夹取规则面板拖拽高度，防止把文件列表压成 0px。
 * 未测到高度时退回静态上限。
 */
export function clampCleanerRulesHeight(desired: number, asideHeight: number): number {
  const safeDesired = Number.isFinite(desired) ? desired : RULES_PANEL_MIN_PX;
  const dynamicMax =
    Number.isFinite(asideHeight) && asideHeight > 0
      ? Math.max(
          RULES_PANEL_MIN_PX,
          asideHeight - CLEANER_FIXED_RESERVE_PX - FILE_LIST_MIN_PX,
        )
      : RULES_PANEL_MAX_PX;
  const upper = Math.min(RULES_PANEL_MAX_PX, dynamicMax);
  return Math.max(RULES_PANEL_MIN_PX, Math.min(upper, safeDesired));
}

/** 规则内容区 CSS max-height：拖拽值与视口高度双保险。 */
export function buildCleanerRulesMaxHeight(rulesHeight: number): string {
  const safe = Number.isFinite(rulesHeight) && rulesHeight > 0 ? rulesHeight : RULES_PANEL_MIN_PX;
  return `min(${Math.round(safe)}px, 38vh)`;
}
