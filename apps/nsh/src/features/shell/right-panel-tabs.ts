import { isDocumentFile } from "../../lib/document-preview";
import {
  activeRightTabObj,
  appNoteId,
  noteTargetOf,
  RIGHT_TAB_LABELS,
  rightOpen,
  runsHere,
  taskAppOf,
} from "../../store/app-store";
import type { RightPanelTabKind, RightTabId } from "../../api/types";

export const RIGHT_TAB_DEFS: { id: RightTabId; label: string; icon: string; keys: string[] }[] = [
  { id: "tasks", get label() { return RIGHT_TAB_LABELS.tasks; }, icon: "layers", keys: ["⌥", "⇧", "⌘", "T"] },
  { id: "outputs", get label() { return RIGHT_TAB_LABELS.outputs; }, icon: "box", keys: ["⌥", "⇧", "⌘", "O"] },
  { id: "browser", get label() { return RIGHT_TAB_LABELS.browser; }, icon: "globe", keys: ["⌥", "⇧", "⌘", "B"] },
  { id: "computers", get label() { return RIGHT_TAB_LABELS.computers; }, icon: "monitor", keys: ["⌥", "⇧", "⌘", "C"] },
  { id: "terminal", get label() { return RIGHT_TAB_LABELS.terminal; }, icon: "terminal", keys: ["⌃", "⇧", "`"] },
  { id: "memory", get label() { return RIGHT_TAB_LABELS.memory; }, icon: "sparkles", keys: ["⌥", "⇧", "⌘", "M"] },
  { id: "side-chat", get label() { return RIGHT_TAB_LABELS["side-chat"]; }, icon: "message", keys: [] },
];

export function tabIconName(kind: RightPanelTabKind): string {
  switch (kind) {
    case "tasks": return "layers";
    case "outputs": return "box";
    case "browser":
    case "app":
    case "output-preview": return "globe";
    case "computers":
    case "computer-live": return "monitor";
    case "terminal": return "terminal";
    case "memory": return "sparkles";
    case "side-chat":
    case "task-thread": return "message";
    case "new-tab": return "plus";
  }
}

export const TAB_ICON_ONLY_PX = 32;
export const TAB_LABEL_MIN_PX = 104;
export const TOOLBAR_ACTIONS_PX = 70;
export const TOOLBAR_ACTION_PX = 28;
export const TRACK_CHROME_PX = 40;

export type TabDrag = { kind: "right-tab"; id: string };

export function tabDragOf(value: unknown): TabDrag | null {
  const v = value as Partial<TabDrag> | null;
  return v?.kind === "right-tab" && typeof v.id === "string" ? (v as TabDrag) : null;
}

export const runningApp = (): string | null => {
  const tab = rightOpen() ? activeRightTabObj() : null;
  const app = tab?.kind === "app" && tab.todoId ? taskAppOf(tab.todoId) : null;
  return app?.status === "running" && runsHere(app) ? tab!.todoId! : null;
};

export const annotatable = (): string | null => {
  const active = rightOpen() ? activeRightTabObj() : null;
  if (!runningApp() && (active?.outputItem?.markdown !== undefined || isDocumentFile(active?.outputItem?.artifact.fileName ?? ""))) return null;
  const id = runningApp() ? appNoteId(runningApp()!) : active?.outputItem?.artifact.attachmentId;
  return id && noteTargetOf(id) ? id : null;
};

export const rightToolbarWidth = (hasHtmlPreview: boolean): number =>
  TOOLBAR_ACTIONS_PX +
  (annotatable() ? TOOLBAR_ACTION_PX : 0) +
  (runningApp() ? TOOLBAR_ACTION_PX : 0) +
  (hasHtmlPreview ? 2 * TOOLBAR_ACTION_PX : 0);
