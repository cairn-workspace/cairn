import type { CairnMachine, MachineWorktree } from "../api/types";

export const worktreeKey = (tree: MachineWorktree) => `${tree.machineId}/${tree.id}`;

export function branchPrefixProblem(raw: string): string | null {
  const prefix = raw.trim();
  if (!prefix) return "前缀不能为空";
  if (!/^[A-Za-z0-9._/-]+$/.test(prefix)) return "只能用英文字母、数字和 . _ - /";
  const bad = prefix.split("/").some((part) => !part || /^[.-]/.test(part) || part.endsWith(".") || part.endsWith(".lock"));
  return bad || prefix.includes("..") ? "Git 不接受这个前缀" : null;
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
