export const PHONE_MIN_TOUCH_TARGET_PT = 44;

export interface UiScaleTokens {
  readonly pageMarginPx: number;
  readonly sectionGapPx: number;
  readonly itemGapPx: number;
  readonly rowHeightPx: number;
  readonly toolbarButtonPx: number;
  readonly iconPx: number;
  readonly titleFontPx: number;
  readonly bodyFontPx: number;
  readonly bodyLineHeightPx: number;
  readonly labelFontPx: number;
  readonly captionFontPx: number;
  readonly minTouchTargetPx: number;
}

export const DESKTOP_SCALE: UiScaleTokens = {
  pageMarginPx: 16,
  sectionGapPx: 14,
  itemGapPx: 6,
  rowHeightPx: 36,
  toolbarButtonPx: 28,
  iconPx: 16,
  titleFontPx: 15,
  bodyFontPx: 14,
  bodyLineHeightPx: 23,
  labelFontPx: 13.5,
  captionFontPx: 12,
  minTouchTargetPx: 28,
} as const;

export const PHONE_SCALE: UiScaleTokens = {
  pageMarginPx: 16,
  sectionGapPx: 20,
  itemGapPx: 10,
  rowHeightPx: 48,
  toolbarButtonPx: PHONE_MIN_TOUCH_TARGET_PT,
  iconPx: 20,
  titleFontPx: 20,
  bodyFontPx: 16,
  bodyLineHeightPx: 24,
  labelFontPx: 15,
  captionFontPx: 13,
  minTouchTargetPx: PHONE_MIN_TOUCH_TARGET_PT,
} as const;

export interface MeasuredTouchTarget {
  pageId: string;
  testID: string;
  width: number;
  height: number;
}

export interface TouchTargetViolation extends MeasuredTouchTarget {
  minRequired: number;
  shortByWidth: number;
  shortByHeight: number;
}

export function resolveUiScale(isPhone: boolean): UiScaleTokens {
  return isPhone ? PHONE_SCALE : DESKTOP_SCALE;
}

/**
 * Audits measured interactive controls across phone pages (e.g. walked from
 * `apps/nsh/feature-map/map.ts`) and returns every control smaller than
 * 44 x 44 pt.
 */
export function auditPhoneTouchTargets(
  targets: readonly MeasuredTouchTarget[],
  minRequired = PHONE_MIN_TOUCH_TARGET_PT,
): TouchTargetViolation[] {
  const violations: TouchTargetViolation[] = [];
  for (const target of targets) {
    const shortByWidth = Math.max(0, minRequired - target.width);
    const shortByHeight = Math.max(0, minRequired - target.height);
    if (shortByWidth > 0 || shortByHeight > 0) {
      violations.push({
        ...target,
        minRequired,
        shortByWidth,
        shortByHeight,
      });
    }
  }
  return violations;
}
