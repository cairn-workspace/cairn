import { signal } from "nsh";
import { fetchWorktrees, patchGitSettings, removeWorktree } from "../api/git-settings";
import type { GitSettings, MachineWorktree } from "../api/types";
import { t } from "../i18n";
import { showToast } from "../lib/toast";
import { worktreeKey } from "../lib/worktrees";
import { bootstrapData, hostConfig } from "./app-store";
import type { HostActionResult } from "./app-store/state";

export const worktrees = signal<MachineWorktree[] | null>(null);
export const worktreesError = signal("");
export const worktreesOpen = signal(false);
export const removingWorktrees = signal<ReadonlySet<string>>(new Set());

export type RemoveWorktreesResult =
  | { ok: true }
  | { ok: false; error: string; failedTrees: readonly MachineWorktree[] };

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function where() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  return host && teamId && bootstrapData()?.gitSettings ? { host, teamId } : null;
}

export async function saveGitSettingsResult(patch: Partial<GitSettings>): Promise<HostActionResult> {
  const at = where();
  if (!at) return { ok: false, error: t("storeProjects.notConnected") };
  try {
    const saved = await patchGitSettings(at.host, at.teamId, patch);
    bootstrapData.update((data) => (data ? { ...data, gitSettings: saved } : data));
    return { ok: true };
  } catch (err) {
    const message = reason(err);
    showToast(t("storeGit.notSaved", { message }), { tone: "error" });
    return { ok: false, error: message };
  }
}

export async function saveGitSettings(patch: Partial<GitSettings>): Promise<boolean> {
  return (await saveGitSettingsResult(patch)).ok;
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

export async function removeWorktreesResult(trees: readonly MachineWorktree[]): Promise<RemoveWorktreesResult> {
  const at = where();
  if (!at) return { ok: false, error: t("storeProjects.notConnected"), failedTrees: trees };
  removingWorktrees.set(new Set(trees.map(worktreeKey)));
  const failed: string[] = [];
  const failedTrees: MachineWorktree[] = [];
  for (const tree of trees) {
    try {
      await removeWorktree(at.host, at.teamId, tree);
      worktrees.update((all) => all && all.filter((other) => worktreeKey(other) !== worktreeKey(tree)));
    } catch (err) {
      failed.push(reason(err));
      failedTrees.push(tree);
    }
  }
  removingWorktrees.set(new Set());
  const removed = trees.length - failed.length;
  if (failed.length > 0) {
    const message =
      removed > 0
        ? t("storeGit.removedPartial", { removed, failed: failed.length, error: failed[0] ?? "" })
        : t("storeGit.removedNone", { error: failed[0] ?? "" });
    showToast(message, { tone: "error" });
    return { ok: false, error: message, failedTrees };
  }
  showToast(removed === 1 ? t("storeGit.removedOne") : t("storeGit.removedMany", { count: removed }), { tone: "ok" });
  return { ok: true };
}

export async function removeWorktrees(trees: readonly MachineWorktree[]): Promise<void> {
  await removeWorktreesResult(trees);
}
