import { cairnFetch } from "./http";
import type { CleanupGroup, HostConfig } from "./types";

export function cleanMachineDisk(
  host: HostConfig,
  teamId: string,
  machineId: string,
  groups: readonly CleanupGroup["id"][],
): Promise<{ freedMb: number }> {
  return cairnFetch(host, `/api/teams/${encodeURIComponent(teamId)}/machines/${encodeURIComponent(machineId)}/cleanup`, {
    method: "POST",
    body: { groups },
  });
}
