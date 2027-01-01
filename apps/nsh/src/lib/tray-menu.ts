import type { MenuItem } from "nsh/desktop";
import type { CairnMachine, CairnTodo } from "../api/types";
import { t } from "../i18n";
import { taskTone } from "./task-standing";
import { deviceName, machineActivity } from "./format";

export const TRAY_MAX_ROWS = 6;

export interface TraySection {
  id: string;
  label: string;
  items: CairnTodo[];
}

export interface TrayMenuInput {
  sections: readonly TraySection[];
  machines: readonly CairnMachine[];
  userName: string | null;
  localRunnerLabel?: string | null;
}

export interface TrayMenuActions {
  openCoordinator: () => void;
  openTask: (todo: CairnTodo) => void;
  openSettings: () => void;
  onToggleLocalRunner?: () => void;
}

const SHOWN_SECTIONS: Record<string, string> = {
  needs_you: "questionmark.circle",
  in_progress: "circle.dashed",
};

const symbolOf = (group: string, todo: CairnTodo): string | undefined =>
  taskTone(todo) === "error" ? "exclamationmark.triangle" : SHOWN_SECTIONS[group];

export function trayWaitingCount(sections: readonly TraySection[]): number {
  return sections.find((s) => s.id === "needs_you")?.items.length ?? 0;
}

export function trayMenuItems(input: TrayMenuInput, actions: TrayMenuActions): MenuItem[] {
  const items: MenuItem[] = [
    { label: "Coordinator", symbol: "bubble.left.and.bubble.right", onSelect: actions.openCoordinator },
    { type: "separator" },
  ];
  const shown = input.sections.filter((s) => s.id in SHOWN_SECTIONS && s.items.length > 0);
  if (shown.length === 0) items.push({ label: t("tray.nothingWaiting"), disabled: true });
  for (const section of shown) {
    items.push({ label: `${section.label} ${section.items.length}`, disabled: true });
    for (const todo of section.items.slice(0, TRAY_MAX_ROWS)) {
      items.push({ label: todo.title, symbol: symbolOf(section.id, todo), onSelect: () => actions.openTask(todo) });
    }
    if (section.items.length > TRAY_MAX_ROWS) {
      items.push({ label: t("tray.moreItems", { count: section.items.length - TRAY_MAX_ROWS }), onSelect: actions.openCoordinator });
    }
  }
  if (input.machines.length > 0) {
    items.push({ type: "separator" }, { label: t("tray.runners"), disabled: true });
    for (const machine of input.machines) {
      items.push({
        label: `${deviceName(machine)} · ${machineActivity(machine)}`,
        symbol: machine.online ? "circle.fill" : "circle",
        disabled: true,
      });
    }
  }
  if (input.localRunnerLabel && actions.onToggleLocalRunner) {
    items.push(
      { type: "separator" },
      { label: input.localRunnerLabel, symbol: "desktopcomputer", onSelect: actions.onToggleLocalRunner },
    );
  }
  items.push(
    { type: "separator" },
    { label: t("tray.settings"), shortcut: "mod+,", onSelect: actions.openSettings },
  );
  if (input.userName) items.push({ label: input.userName, symbol: "person.crop.circle", disabled: true });
  items.push({ role: "quit", label: t("tray.quit") });
  return items;
}
