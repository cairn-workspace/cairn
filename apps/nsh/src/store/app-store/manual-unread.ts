import { signal, Storage } from "nsh";
import {
  DEFAULT_SIDEBAR_LIST_OPTIONS,
  parseManualUnreadIds,
  parseSidebarListOptions,
  type SidebarGroupBy,
  type SidebarHideFinishedDays,
  type SidebarListOptions,
  type SidebarTaskState,
  toggleSidebarStateList,
} from "../../lib/sidebar-list-options";
import { STORAGE_KEYS } from "../../lib/storage-keys";

export const sidebarListOptions = signal<SidebarListOptions>({
  ...DEFAULT_SIDEBAR_LIST_OPTIONS,
  states: [...DEFAULT_SIDEBAR_LIST_OPTIONS.states],
});

export const manualUnreadTodoIds = signal<string[]>([]);

function persistSidebarListOptions(next: SidebarListOptions) {
  sidebarListOptions.set(next);
  void Storage.setItem(STORAGE_KEYS.SIDEBAR_LIST_OPTIONS, JSON.stringify(next)).catch(() => {});
}

function persistManualUnreadIds(next: string[]) {
  manualUnreadTodoIds.set(next);
  void Storage.setItem(STORAGE_KEYS.MANUAL_UNREAD_TODOS, JSON.stringify(next)).catch(() => {});
}

export async function loadSidebarListPrefs() {
  const [rawOpts, rawUnread] = await Promise.all([
    Storage.getItem(STORAGE_KEYS.SIDEBAR_LIST_OPTIONS).catch(() => null),
    Storage.getItem(STORAGE_KEYS.MANUAL_UNREAD_TODOS).catch(() => null),
  ]);
  sidebarListOptions.set(parseSidebarListOptions(rawOpts));
  manualUnreadTodoIds.set(parseManualUnreadIds(rawUnread));
}

export function setSidebarGroupBy(groupBy: SidebarGroupBy) {
  persistSidebarListOptions({ ...sidebarListOptions(), groupBy });
}

export function setSidebarProjectFilter(projectId: string | null) {
  persistSidebarListOptions({ ...sidebarListOptions(), projectId });
}

export function toggleSidebarStateFilter(state: SidebarTaskState) {
  const current = sidebarListOptions();
  const nextStates = toggleSidebarStateList(current.states, state);
  persistSidebarListOptions({ ...current, states: nextStates });
}

export function setSidebarHideFinishedAfterDays(days: SidebarHideFinishedDays) {
  persistSidebarListOptions({ ...sidebarListOptions(), hideFinishedAfterDays: days });
}

export function resetSidebarListOptions() {
  persistSidebarListOptions({
    ...DEFAULT_SIDEBAR_LIST_OPTIONS,
    states: [...DEFAULT_SIDEBAR_LIST_OPTIONS.states],
  });
}

export function isTodoManualUnread(todoId: string): boolean {
  return manualUnreadTodoIds().includes(todoId);
}

export function markTodoUnread(todoId: string) {
  const current = manualUnreadTodoIds();
  if (current.includes(todoId)) return;
  persistManualUnreadIds([...current, todoId]);
}

export function markTodoRead(todoId: string) {
  const current = manualUnreadTodoIds();
  if (!current.includes(todoId)) return;
  persistManualUnreadIds(current.filter((id) => id !== todoId));
}

export function toggleTodoManualUnread(todoId: string) {
  if (isTodoManualUnread(todoId)) {
    markTodoRead(todoId);
  } else {
    markTodoUnread(todoId);
  }
}
