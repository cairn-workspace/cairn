import type { RightPanelTab, RightPanelTabKind } from "../api/types";

export const KEEP_ALIVE_TAB_LIMIT = 8;

const KEEP_ALIVE_TAB_KINDS: ReadonlySet<RightPanelTabKind> = new Set([
  "output-preview",
  "app",
  "browser",
  "terminal",
]);

export function isKeepAliveTabKind(kind: RightPanelTabKind): boolean {
  return KEEP_ALIVE_TAB_KINDS.has(kind);
}

export function reconcileKeepAliveTabIds(
  prevIds: readonly string[],
  openTabs: readonly RightPanelTab[],
  activeId: string | null,
  maxCount = KEEP_ALIVE_TAB_LIMIT,
): string[] {
  const openKeepAlive = new Set<string>();
  for (const tab of openTabs) {
    if (isKeepAliveTabKind(tab.kind)) openKeepAlive.add(tab.id);
  }
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of prevIds) {
    if (!openKeepAlive.has(id) || seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  if (activeId !== null && openKeepAlive.has(activeId)) {
    const idx = next.indexOf(activeId);
    if (idx !== -1) next.splice(idx, 1);
    next.push(activeId);
  }
  const limit = Math.max(1, maxCount);
  while (next.length > limit) {
    next.shift();
  }
  return next;
}
