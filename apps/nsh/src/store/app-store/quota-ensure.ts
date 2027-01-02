import { computed, effect } from "nsh";
import { ensureFreshMachineQuota } from "../../api/cairn-client";
import { createQuotaEnsureGate, type QuotaEnsureTrigger } from "../../lib/quota-ensure";
import { bootstrapData, hostConfig, runnersPopoverOpen, settingsOpen, settingsSection, settingsMachineId, sidebarAccountsDetailOpen, trayPopoverOpen } from "./state";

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

/** Asks for fresh quotas when a machine's accounts come on screen, whichever way the owner got there. */
export function refreshQuotaOnShow(shown: () => { id: string; online?: boolean } | null): void {
  const machineId = computed(() => {
    const machine = shown();
    return machine?.online ? machine.id : null;
  });
  effect(() => {
    const id = machineId();
    if (id) requestQuotaEnsureFresh("open", "panel_open", [id]);
  });
}

function quotaSurfaceVisible(): boolean {
  return (
    (settingsOpen() && (settingsSection() === "models" || (settingsSection() === "machines" && Boolean(settingsMachineId())))) ||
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
