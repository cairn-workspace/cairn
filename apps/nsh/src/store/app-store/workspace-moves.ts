import { untracked } from "nsh";
import type { CairnBootstrap } from "../../api/types";
import { animateLayout } from "../../lib/animate-layout";
import { bootstrapData } from "./state";

const placesOf = (data: CairnBootstrap) =>
  data.todos
    .filter((todo) => !todo.archivedAt)
    .map((todo) => `${todo.id}:${todo.projectId ?? ""}:${todo.section ?? ""}`)
    .sort()
    .join("|");

export function showWorkspace(data: CairnBootstrap | null) {
  const shown = untracked(bootstrapData);
  if (shown && data && placesOf(shown) !== placesOf(data)) animateLayout("spring");
  bootstrapData.set(data);
}
