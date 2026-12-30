import { teamGitSettingsPath, teamWorktreePath, teamWorktreesPath } from "../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch } from "./http";
import type { GitSettings, HostConfig, MachineWorktree } from "./types";

export function patchGitSettings(host: HostConfig, teamId: string, patch: Partial<GitSettings>): Promise<GitSettings> {
  return cairnFetch(host, teamGitSettingsPath(teamId), { method: "PATCH", body: patch });
}

export function fetchWorktrees(host: HostConfig, teamId: string): Promise<{ worktrees: MachineWorktree[] }> {
  return cairnFetch(host, teamWorktreesPath(teamId));
}

export function removeWorktree(host: HostConfig, teamId: string, tree: MachineWorktree): Promise<unknown> {
  return cairnFetch(
    host,
    teamWorktreePath(teamId, tree.machineId, tree.id),
    { method: "DELETE" },
  );
}
