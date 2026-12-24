import { branchPrefixProblem as sharedBranchPrefixProblem } from "../../../../packages/shared/src/git-settings";
import type { CairnMachine, MachineWorktree } from "../api/types";

export const worktreeKey = (tree: MachineWorktree) => `${tree.machineId}/${tree.id}`;

export function branchPrefixProblem(raw: string): string | null {
  const problem = sharedBranchPrefixProblem(raw);
  if (problem === null) return null;
  if (problem === "Branch prefix cannot be empty") return "前缀不能为空";
  if (problem === "Branch prefix is too long") return "前缀太长（最多 128 个字符）";
  if (problem.startsWith("Branch prefix may only contain")) return "只能用英文字母、数字和 . _ - /";
  return "Git 不接受这个前缀";
}

export function splitBranch(branch: string): { lead: string; name: string } {
  const at = branch.lastIndexOf("/") + 1;
  return { lead: branch.slice(0, at), name: branch.slice(at) };
}

export function whyKept(tree: MachineWorktree, machine: CairnMachine | undefined): string | null {
  if (tree.running) return "任务正在用";
  if (!machine?.online) return "电脑离线";
  return null;
}

export function finishedWorktrees(trees: readonly MachineWorktree[], machines: readonly CairnMachine[]): MachineWorktree[] {
  return trees.filter((tree) => !tree.onlyHere && !whyKept(tree, machines.find((m) => m.id === tree.machineId)));
}
