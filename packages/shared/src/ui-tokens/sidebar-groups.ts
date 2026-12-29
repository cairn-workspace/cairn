export const DEFAULT_SIDEBAR_GROUP = '项目';
export const NEW_SIDEBAR_GROUP_BASE = '新分组';
export const DOUBLE_CLICK_WINDOW_MS = 450;

export interface SidebarGroupProjectRef {
  id: string;
  group?: string | null;
}

export interface GroupRenamePlan {
  oldGroup: string;
  nextGroup: string;
  projectIds: string[];
}

export interface GroupDissolvePlan {
  groupName: string;
  projectIds: string[];
}

export interface MoveTargetGroupOption {
  name: string;
  current: boolean;
}

export function normalizeInlineRename(raw: string, current: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === current.trim()) return null;
  return trimmed;
}

export function nextNewGroupName(
  existingGroups: readonly string[],
  defaultGroup: string = DEFAULT_SIDEBAR_GROUP,
): string {
  const taken = new Set<string>([defaultGroup]);
  for (const name of existingGroups) {
    const trimmed = name.trim();
    if (trimmed) taken.add(trimmed);
  }
  if (!taken.has(NEW_SIDEBAR_GROUP_BASE)) return NEW_SIDEBAR_GROUP_BASE;
  let suffix = 2;
  while (taken.has(`${NEW_SIDEBAR_GROUP_BASE} ${suffix}`)) {
    suffix += 1;
  }
  return `${NEW_SIDEBAR_GROUP_BASE} ${suffix}`;
}

export function planGroupRename(
  projects: readonly SidebarGroupProjectRef[],
  oldGroup: string,
  nextGroup: string,
  defaultGroup: string = DEFAULT_SIDEBAR_GROUP,
): GroupRenamePlan | null {
  const from = oldGroup.trim();
  if (!from || from === defaultGroup) return null;
  const to = normalizeInlineRename(nextGroup, from);
  if (!to || to === defaultGroup) return null;
  const projectIds = projects
    .filter((project) => (project.group ?? '').trim() === from)
    .map((project) => project.id);
  if (projectIds.length === 0) return null;
  return { oldGroup: from, nextGroup: to, projectIds };
}

export function planGroupDissolve(
  projects: readonly SidebarGroupProjectRef[],
  groupName: string,
  defaultGroup: string = DEFAULT_SIDEBAR_GROUP,
): GroupDissolvePlan | null {
  const target = groupName.trim();
  if (!target || target === defaultGroup) return null;
  const projectIds = projects
    .filter((project) => (project.group ?? '').trim() === target)
    .map((project) => project.id);
  if (projectIds.length === 0) return null;
  return { groupName: target, projectIds };
}

export function listMoveTargetGroups(
  existingGroups: readonly string[],
  currentGroup: string,
  defaultGroup: string = DEFAULT_SIDEBAR_GROUP,
): MoveTargetGroupOption[] {
  const custom = new Set<string>();
  for (const group of existingGroups) {
    const trimmed = group.trim();
    if (trimmed && trimmed !== defaultGroup) custom.add(trimmed);
  }
  const ordered = [defaultGroup, ...Array.from(custom).sort((a, b) => a.localeCompare(b))];
  return ordered.map((name) => ({ name, current: name === currentGroup }));
}

export function isDoubleClickPress(
  clickCount: number,
  nowMs: number,
  lastPressMs: number,
  thresholdMs: number = DOUBLE_CLICK_WINDOW_MS,
): boolean {
  if (clickCount >= 2) return true;
  if (clickCount === 1 && lastPressMs > 0 && nowMs - lastPressMs <= thresholdMs) return true;
  return false;
}
