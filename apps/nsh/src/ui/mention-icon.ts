import type { Mention } from "../lib/mentions";
import { activeProjects } from "../store/app-store";
import { MENTION_ICONS } from "./composer-editor";
import { projectIconName } from "./icons";

export function mentionIcon(mention: Mention): string {
  if (mention.kind !== "project") return MENTION_ICONS[mention.kind];
  return projectIconName(activeProjects().find((project) => project.id === mention.id)?.icon, mention.label);
}
