import { signal, Storage } from "nsh";
import { parseManualUnreadIds } from "../../lib/manual-unread";
import { STORAGE_KEYS } from "../../lib/storage-keys";

export const manualUnreadTodoIds = signal<string[]>([]);

function persistManualUnreadIds(next: string[]) {
  manualUnreadTodoIds.set(next);
  void Storage.setItem(STORAGE_KEYS.MANUAL_UNREAD_TODOS, JSON.stringify(next)).catch(() => {});
}

export async function loadManualUnread() {
  const raw = await Storage.getItem(STORAGE_KEYS.MANUAL_UNREAD_TODOS).catch(() => null);
  manualUnreadTodoIds.set(parseManualUnreadIds(raw));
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
