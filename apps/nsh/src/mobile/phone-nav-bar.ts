export const PHONE_BAR_BUTTON_SIZE_PT = 44;

export interface PhoneBarActionInput {
  id: string;
  label: string;
  sfSymbol?: string;
  widthPt?: number;
  heightPt?: number;
}

export interface PhoneNavBarItem {
  id: string;
  label: string;
  sfSymbol?: string;
  widthPt: number;
  heightPt: number;
  useNativeBarItem: boolean;
}

export interface PhoneNavBarInput {
  pageId: string;
  title: string;
  canGoBack: boolean;
  rightActions?: readonly PhoneBarActionInput[];
}

export interface PhoneNavBarConfig {
  pageId: string;
  title: string;
  canGoBack: boolean;
  showInlinePageTitle: boolean;
  showInlineBackLink: boolean;
  headerRightItems: readonly PhoneNavBarItem[];
}

export interface PhoneBarAuditIssue {
  pageId: string;
  code: 'duplicate_title' | 'duplicate_back' | 'undersized_bar_button';
  detail: string;
}

export interface PhoneProjectHeaderLayout {
  title: string;
  icon: string | null;
  iconSizePt: number;
  titleGapPt: number;
  maxTitleLines: 1;
  showDuplicateBackLink: false;
}

export function buildPhoneNavBarConfig(input: PhoneNavBarInput): PhoneNavBarConfig {
  const headerRightItems: PhoneNavBarItem[] = (input.rightActions ?? []).map((action) => ({
    id: action.id,
    label: action.label,
    ...(action.sfSymbol !== undefined ? { sfSymbol: action.sfSymbol } : {}),
    widthPt: Math.max(PHONE_BAR_BUTTON_SIZE_PT, action.widthPt ?? PHONE_BAR_BUTTON_SIZE_PT),
    heightPt: Math.max(PHONE_BAR_BUTTON_SIZE_PT, action.heightPt ?? PHONE_BAR_BUTTON_SIZE_PT),
    useNativeBarItem: true,
  }));

  return {
    pageId: input.pageId,
    title: input.title,
    canGoBack: input.canGoBack,
    showInlinePageTitle: false,
    showInlineBackLink: false,
    headerRightItems,
  };
}

export function auditPhoneBarConsistency(
  bars: readonly PhoneNavBarConfig[],
): PhoneBarAuditIssue[] {
  const issues: PhoneBarAuditIssue[] = [];
  for (const bar of bars) {
    if (bar.showInlinePageTitle) {
      issues.push({
        pageId: bar.pageId,
        code: 'duplicate_title',
        detail: `${bar.pageId} renders both a nav-bar title and an inline page title`,
      });
    }
    if (bar.canGoBack && bar.showInlineBackLink) {
      issues.push({
        pageId: bar.pageId,
        code: 'duplicate_back',
        detail: `${bar.pageId} renders both a nav-bar back button and an inline back link`,
      });
    }
    for (const item of bar.headerRightItems) {
      if (item.widthPt < PHONE_BAR_BUTTON_SIZE_PT || item.heightPt < PHONE_BAR_BUTTON_SIZE_PT) {
        issues.push({
          pageId: bar.pageId,
          code: 'undersized_bar_button',
          detail: `${bar.pageId}:${item.id} is ${item.widthPt}x${item.heightPt}pt (< ${PHONE_BAR_BUTTON_SIZE_PT}pt)`,
        });
      }
    }
  }
  return issues;
}

export function resolvePhoneProjectHeaderLayout(input: {
  name: string;
  icon?: string | null;
}): PhoneProjectHeaderLayout {
  return {
    title: input.name.trim(),
    icon: input.icon ?? null,
    iconSizePt: 28,
    titleGapPt: 10,
    maxTitleLines: 1,
    showDuplicateBackLink: false,
  };
}
