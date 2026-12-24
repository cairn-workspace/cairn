export type PhonePanelKind = 'tasks' | 'outputs' | 'computers' | 'browser' | 'memory';

export interface PhoneTaskChrome {
  readonly showInlineHeaderStrip: false;
  readonly topBarMoreMenu: true;
}

export interface PhoneTaskAccountOption {
  id: string;
  label: string;
  selected: boolean;
}

export type PhoneTaskMoreMenuNode =
  | { kind: 'separator' }
  | {
      kind: 'action';
      id: string;
      label: string;
      destructive?: boolean;
      onSelect: () => void;
    }
  | {
      kind: 'submenu';
      id: string;
      label: string;
      items: readonly {
        kind: 'action';
        id: string;
        label: string;
        checked: boolean;
        onSelect: () => void;
      }[];
    };

export interface BuildPhoneTaskMoreMenuInput {
  accounts: readonly PhoneTaskAccountOption[];
  helpersCount: number;
  onSelectAccount: (accountId: string) => void;
  onOpenHelpers: () => void;
  onArchiveTask?: () => void;
}

export interface PhoneStartPageSpacing {
  readonly greetingToSuggestionGapPt: number;
  readonly suggestionGapPt: number;
  readonly suggestionMinHeightPt: number;
  readonly horizontalPaddingPt: number;
}

export interface PhoneQuestionCardLayout {
  readonly cardPaddingPt: number;
  readonly promptToOptionsGapPt: number;
  readonly optionGapPt: number;
  readonly optionMinHeightPt: number;
  readonly optionHorizontalPaddingPt: number;
}

export interface PhonePanelLayout {
  readonly kind: PhonePanelKind;
  readonly fullWidth: true;
  readonly maxWidthPt: null;
  readonly horizontalPaddingPt: number;
  readonly cardPaddingPt: number;
  readonly itemGapPt: number;
  readonly rowMinHeightPt: number;
}

export function resolvePhoneTaskChrome(): PhoneTaskChrome {
  return {
    showInlineHeaderStrip: false,
    topBarMoreMenu: true,
  };
}

export function buildPhoneTaskMoreMenu(
  input: BuildPhoneTaskMoreMenuInput,
): PhoneTaskMoreMenuNode[] {
  const nodes: PhoneTaskMoreMenuNode[] = [];

  if (input.accounts.length > 0) {
    nodes.push({
      kind: 'submenu',
      id: 'account',
      label: 'Account',
      items: input.accounts.map((account) => ({
        kind: 'action',
        id: account.id,
        label: account.label,
        checked: account.selected,
        onSelect: () => input.onSelectAccount(account.id),
      })),
    });
  }

  nodes.push({
    kind: 'action',
    id: 'helpers',
    label: input.helpersCount > 0 ? `Helpers (${input.helpersCount})` : 'Helpers',
    onSelect: input.onOpenHelpers,
  });

  if (input.onArchiveTask !== undefined) {
    nodes.push({ kind: 'separator' });
    nodes.push({
      kind: 'action',
      id: 'archive',
      label: 'Archive task',
      destructive: true,
      onSelect: input.onArchiveTask,
    });
  }

  return nodes;
}

export function resolvePhoneStartPageSpacing(): PhoneStartPageSpacing {
  return {
    greetingToSuggestionGapPt: 28,
    suggestionGapPt: 12,
    suggestionMinHeightPt: 48,
    horizontalPaddingPt: 20,
  };
}

export function resolvePhoneQuestionCardLayout(): PhoneQuestionCardLayout {
  return {
    cardPaddingPt: 18,
    promptToOptionsGapPt: 16,
    optionGapPt: 12,
    optionMinHeightPt: 48,
    optionHorizontalPaddingPt: 16,
  };
}

export function resolvePhonePanelLayout(kind: PhonePanelKind): PhonePanelLayout {
  return {
    kind,
    fullWidth: true,
    maxWidthPt: null,
    horizontalPaddingPt: 16,
    cardPaddingPt: 16,
    itemGapPt: 12,
    rowMinHeightPt: 52,
  };
}
