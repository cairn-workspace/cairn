import { machineDiskCleanupPath } from "../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch } from "./http";
import type { CleanupGroup, HostConfig } from "./types";

export function cleanMachineDisk(
  host: HostConfig,
  teamId: string,
  machineId: string,
  groups: readonly CleanupGroup["id"][],
): Promise<{ freedMb: number }> {
  return cairnFetch(host, machineDiskCleanupPath(teamId, machineId), {
    method: "POST",
    body: { groups },
  });
}
