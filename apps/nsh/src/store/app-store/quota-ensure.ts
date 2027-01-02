import { ensureFreshMachineQuota } from "../../api/cairn-client";
import { createQuotaEnsureGate, type QuotaEnsureTrigger } from "../../lib/quota-ensure";
import { bootstrapData, hostConfig, runnersPopoverOpen, settingsOpen, settingsMachineId,
  settingsSection, sidebarAccountsDetailOpen, trayPopoverOpen } from "./state";

const gate = createQuotaEnsureGate({
  post: async (body) => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (!host || !teamId) return;
    await ensureFreshMachineQuota(host, teamId, {
      trigger: body.trigger,
      ...(body.machineIds !== undefined ? { machineIds: [...body.machineIds] } : {}),
    });
  },
});

function quotaSurfaceVisible(): boolean {
  return (
    (settingsOpen() && settingsSection() === "models") ||
    (settingsOpen() && settingsSection() === "machines" && Boolean(settingsMachineId())) ||
    trayPopoverOpen() ||
    (runnersPopoverOpen() && sidebarAccountsDetailOpen())
  );
}

export function requestQuotaEnsureFresh(
  kind: "open" | "foreground" | "manual",
  trigger: QuotaEnsureTrigger = "panel_open",
  machineIds?: readonly string[],
): boolean {
  if (kind === "manual") return gate.manual();
  if (kind === "open") return gate.open(trigger, machineIds);
  if (!quotaSurfaceVisible()) return false;
  return gate.foreground();
}
