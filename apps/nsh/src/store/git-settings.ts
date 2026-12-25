import { signal } from "nsh";
import { fetchWorktrees, patchGitSettings, removeWorktree } from "../api/git-settings";
import type { GitSettings, MachineWorktree } from "../api/types";
import { t } from "../i18n";
import { showToast } from "../lib/toast";
import { worktreeKey } from "../lib/worktrees";
import { bootstrapData, hostConfig } from "./app-store";

export const worktrees = signal<MachineWorktree[] | null>(null);
export const worktreesError = signal("");
export const worktreesOpen = signal(false);
export const removingWorktrees = signal<ReadonlySet<string>>(new Set());

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function where() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  return host && teamId && bootstrapData()?.gitSettings ? { host, teamId } : null;
}

export async function saveGitSettings(patch: Partial<GitSettings>): Promise<boolean> {
  const at = where();
  if (!at) return false;
  try {
    const saved = await patchGitSettings(at.host, at.teamId, patch);
    bootstrapData.update((data) => (data ? { ...data, gitSettings: saved } : data));
    return true;
  } catch (err) {
    showToast(t("storeGit.notSaved", { message: reason(err) }), { tone: "error" });
    return false;
  }
}

export async function loadWorktrees(): Promise<void> {
  const at = where();
  if (!at) return;
  try {
    const found = await fetchWorktrees(at.host, at.teamId);
    worktrees.set(found.worktrees);
    worktreesError.set("");
  } catch (err) {
    worktreesError.set(reason(err));
  }
}

export async function removeWorktrees(trees: readonly MachineWorktree[]): Promise<void> {
  const at = where();
  if (!at) return;
  removingWorktrees.set(new Set(trees.map(worktreeKey)));
  const failed: string[] = [];
  for (const tree of trees) {
    try {
      await removeWorktree(at.host, at.teamId, tree);
      worktrees.update((all) => all && all.filter((other) => worktreeKey(other) !== worktreeKey(tree)));
    } catch (err) {
      failed.push(reason(err));
    }
  }
  removingWorktrees.set(new Set());
  const removed = trees.length - failed.length;
  if (failed.length > 0) {
    showToast(
      removed > 0
        ? t("storeGit.removedPartial", { removed, failed: failed.length, error: failed[0] ?? "" })
        : t("storeGit.removedNone", { error: failed[0] ?? "" }),
      { tone: "error" },
    );
  } else {
    showToast(removed === 1 ? t("storeGit.removedOne") : t("storeGit.removedMany", { count: removed }), { tone: "ok" });
  }
}
