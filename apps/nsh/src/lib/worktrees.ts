import { branchPrefixProblem as sharedBranchPrefixProblem } from "../../../../packages/shared/src/tools/git-settings";
import type { CairnMachine, MachineWorktree } from "../api/types";
import { t } from "../i18n";

export const worktreeKey = (tree: MachineWorktree) => `${tree.machineId}/${tree.id}`;

export function branchPrefixProblem(raw: string): string | null {
  const problem = sharedBranchPrefixProblem(raw);
  if (problem === null) return null;
  if (problem === "Branch prefix cannot be empty") return t("worktrees.err.empty");
  if (problem === "Branch prefix is too long") return t("worktrees.err.tooLong");
  if (problem.startsWith("Branch prefix may only contain")) return t("worktrees.err.invalidChars");
  return t("worktrees.err.generic");
}

export function splitBranch(branch: string): { lead: string; name: string } {
  const at = branch.lastIndexOf("/") + 1;
  return { lead: branch.slice(0, at), name: branch.slice(at) };
}

export function whyKept(tree: MachineWorktree, machine: CairnMachine | undefined): string | null {
  if (tree.running) return t("worktrees.kept.running");
  if (!machine?.online) return t("worktrees.kept.offline");
  return null;
}

export function finishedWorktrees(trees: readonly MachineWorktree[], machines: readonly CairnMachine[]): MachineWorktree[] {
  return trees.filter((tree) => !tree.onlyHere && !whyKept(tree, machines.find((m) => m.id === tree.machineId)));
}
