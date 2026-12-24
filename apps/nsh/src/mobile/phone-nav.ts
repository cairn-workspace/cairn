export type PhoneNavPage =
  | { kind: 'settings_root'; title: string }
  | { kind: 'settings_section'; section: string; title: string }
  | { kind: 'settings_machine'; machineId: string; title: string }
  | { kind: 'settings_project'; projectId: string; title: string }
  | { kind: 'settings_automation'; automationId: string; title: string };

export interface PhoneNavBarState {
  title: string;
  backLabel: string | null;
  canGoBack: boolean;
  hideInnerBackLink: boolean;
}

export interface PhoneNavPopResult {
  popped: PhoneNavPage | null;
  current: PhoneNavPage;
}

export interface PhoneNavOptions {
  onPop?: (popped: PhoneNavPage, nextCurrent: PhoneNavPage) => void;
}

export interface PhoneNavController {
  current(): PhoneNavPage;
  depth(): number;
  stack(): readonly PhoneNavPage[];
  canGoBack(): boolean;
  push(page: PhoneNavPage): void;
  replaceTop(page: PhoneNavPage): void;
  pop(): PhoneNavPopResult;
  handleEdgeSwipeBack(): PhoneNavPopResult;
  currentBarState(): PhoneNavBarState;
}

function isSamePageIdentity(a: PhoneNavPage, b: PhoneNavPage): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'settings_root':
      return true;
    case 'settings_section':
      return b.kind === 'settings_section' && a.section === b.section;
    case 'settings_machine':
      return b.kind === 'settings_machine' && a.machineId === b.machineId;
    case 'settings_project':
      return b.kind === 'settings_project' && a.projectId === b.projectId;
    case 'settings_automation':
      return b.kind === 'settings_automation' && a.automationId === b.automationId;
  }
}

/**
 * Returns true when the active phone navigation page is a second-level Settings
 * detail page (`machine`, `project`, or `automation`) whose title and back
 * action are owned by the phone navigation bar, so the embedded section back
 * link must be hidden to avoid duplicate navigation chrome.
 */
export function shouldHideInnerSettingsBackLink(page: PhoneNavPage): boolean {
  return (
    page.kind === 'settings_machine' ||
    page.kind === 'settings_project' ||
    page.kind === 'settings_automation'
  );
}

/**
 * Creates a phone navigation stack supporting two-level Settings sections
 * (root -> section -> machine/project/automation detail) with single-level
 * left-edge swipe back popping.
 */
export function createPhoneNav(
  root: PhoneNavPage,
  options?: PhoneNavOptions,
): PhoneNavController {
  const entries: PhoneNavPage[] = [root];

  const current = (): PhoneNavPage => entries[entries.length - 1] ?? root;

  const pop = (): PhoneNavPopResult => {
    if (entries.length <= 1) {
      return { popped: null, current: current() };
    }
    const popped = entries.pop() ?? null;
    const next = current();
    if (popped !== null) {
      options?.onPop?.(popped, next);
    }
    return { popped, current: next };
  };

  return {
    current,
    depth: () => entries.length,
    stack: () => [...entries],
    canGoBack: () => entries.length > 1,
    push(page: PhoneNavPage): void {
      const top = current();
      if (isSamePageIdentity(top, page)) {
        entries[entries.length - 1] = page;
        return;
      }
      entries.push(page);
    },
    replaceTop(page: PhoneNavPage): void {
      entries[entries.length - 1] = page;
    },
    pop,
    handleEdgeSwipeBack: pop,
    currentBarState(): PhoneNavBarState {
      const active = current();
      const parent = entries.length > 1 ? (entries[entries.length - 2] ?? null) : null;
      return {
        title: active.title,
        backLabel: parent !== null ? parent.title : null,
        canGoBack: parent !== null,
        hideInnerBackLink: shouldHideInnerSettingsBackLink(active),
      };
    },
  };
}
