import { cairnFetch } from "./http";
import type { GitSettings, HostConfig, MachineWorktree } from "./types";

const team = (teamId: string) => `/api/teams/${encodeURIComponent(teamId)}`;

export function patchGitSettings(host: HostConfig, teamId: string, patch: Partial<GitSettings>): Promise<GitSettings> {
  return cairnFetch(host, `${team(teamId)}/git-settings`, { method: "PATCH", body: patch });
}

export function fetchWorktrees(host: HostConfig, teamId: string): Promise<{ worktrees: MachineWorktree[] }> {
  return cairnFetch(host, `${team(teamId)}/worktrees`);
}

export function removeWorktree(host: HostConfig, teamId: string, tree: MachineWorktree): Promise<unknown> {
  return cairnFetch(
    host,
    `${team(teamId)}/worktrees/${encodeURIComponent(tree.machineId)}/${encodeURIComponent(tree.id)}`,
    { method: "DELETE" },
  );
}
