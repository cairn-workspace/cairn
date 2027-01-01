import { untracked } from "nsh";
import { isCompletedSidebarTodo } from "../../../../../packages/shared/src/ui-tokens/sidebar-task-tree";
import type { CairnBootstrap } from "../../api/types";
import { keepUnchanged } from "../../lib/keep-unchanged";
import { animateLayout } from "../../lib/animate-layout";
import {
  activeRightTabId,
  bootstrapData,
  foldedCoordinator,
  foldedProjects,
  liveStreamText,
  rightOpen,
  rightTabs,
  sidebarOpen,
} from "./state";

let quietWorkspaceDepth = 0;

export function runQuietWorkspaceUpdate<T>(fn: () => T): T {
  quietWorkspaceDepth += 1;
  try {
    return fn();
  } finally {
    quietWorkspaceDepth -= 1;
  }
}

function visibleWorkspaceSignature(data: CairnBootstrap): string {
  const showSidebar = untracked(sidebarOpen);
  const showRightTasks =
    untracked(rightOpen) &&
    untracked(rightTabs).find((tab) => tab.id === untracked(activeRightTabId))?.kind === "tasks";
  if (!showSidebar && !showRightTasks) return "";

  const parts: string[] = [];
  if (showSidebar) {
    const coordFolded = untracked(foldedCoordinator);
    const projFolded = untracked(foldedProjects);
    const sidebarItems: string[] = [];
    for (const todo of data.todos) {
      if (todo.archivedAt || isCompletedSidebarTodo(todo)) continue;
      if (todo.projectId ? projFolded[todo.projectId] : coordFolded) continue;
      const bucket = (todo.section ?? "") === "up_next" ? "q" : "p";
      sidebarItems.push(`${todo.id}:${todo.projectId ?? ""}:${bucket}`);
    }
    sidebarItems.sort();
    parts.push(`s:${sidebarItems.join("|")}`);
  }
  if (showRightTasks) {
    const rightItems: string[] = [];
    for (const todo of data.todos) {
      if (todo.archivedAt) continue;
      rightItems.push(`${todo.id}:${todo.section ?? ""}`);
    }
    rightItems.sort();
    parts.push(`r:${rightItems.join("|")}`);
  }
  return parts.join("||");
}

export function showWorkspace(
  data: CairnBootstrap | null,
  opts?: { quiet?: boolean; animate?: boolean },
) {
  const shown = untracked(bootstrapData);
  const isQuiet = opts?.quiet === true || quietWorkspaceDepth > 0;
  const streaming = isQuiet && untracked(liveStreamText).length > 0;
  if (
    opts?.animate !== false &&
    !streaming &&
    shown &&
    data &&
    shown.teamId === data.teamId &&
    visibleWorkspaceSignature(shown) !== visibleWorkspaceSignature(data)
  ) {
    animateLayout("spring");
  }
  bootstrapData.set(keepUnchanged(shown, data));
}
