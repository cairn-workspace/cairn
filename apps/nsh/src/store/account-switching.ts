import {
  type MultiAccountPolicyState,
  resolveMultiAccountPolicyState,
} from "../../../../packages/shared/src/records/account-policy";
import type { AccountRoutingMode } from "../../../../packages/shared/src/records/account-weight";
import { patchTeam, setHostAccountRoutingMode } from "../api/cairn-client";
import type { CairnMachine } from "../api/types";
import { t } from "../i18n";
import { accountsOnHosts } from "../lib/accounts";
import { showToast } from "../lib/toast";
import { bootstrapData, hostConfig } from "./app-store";

const teamRecord = () => {
  const data = bootstrapData();
  return data?.teams?.find((team) => team.id === data.teamId) ?? null;
};

export function automaticSwitching(): boolean | null {
  return teamRecord()?.automaticAccountSwitching ?? null;
}

function showTeamAutoSwitch(on: boolean) {
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          teams: data.teams?.map((team) => (team.id === data.teamId ? { ...team, automaticAccountSwitching: on } : team)),
        }
      : data,
  );
}

function showVendorRoutingMode(vendor: string, mode: AccountRoutingMode | undefined, hostIds: ReadonlySet<string>) {
  bootstrapData.update((data) => {
    if (!data) return data;
    const updateMachine = (machine: CairnMachine): CairnMachine => {
      if (!hostIds.has(machine.id)) return machine;
      const slot = machine.capabilities?.accounts?.[vendor];
      if (!slot) return machine;
      const nextSlot = mode === undefined ? { ...slot } : { ...slot, routingMode: mode };
      if (mode === undefined) delete nextSlot.routingMode;
      return {
        ...machine,
        capabilities: {
          ...machine.capabilities,
          accounts: {
            ...machine.capabilities?.accounts,
            [vendor]: nextSlot,
          },
        },
      };
    };
    return {
      ...data,
      machines: data.machines.map(updateMachine),
    };
  });
}

export function vendorPolicyState(vendor: string, hosts: readonly CairnMachine[]): MultiAccountPolicyState {
  const held = accountsOnHosts(hosts, vendor);
  return resolveMultiAccountPolicyState({
    vendor,
    slots: held.map((entry) => entry.slot),
    automaticSwitching: automaticSwitching(),
  });
}

export async function setAutomaticSwitching(on: boolean): Promise<void> {
  const host = hostConfig();
  const team = teamRecord();
  const before = automaticSwitching();
  if (!host || !team || before === null) return;
  showTeamAutoSwitch(on);
  try {
    const saved = await patchTeam(host, team.id, { automaticAccountSwitching: on });
    showTeamAutoSwitch(saved.automaticAccountSwitching ?? on);
  } catch (err) {
    showTeamAutoSwitch(before);
    showToast(t("storeSwitch.notSaved", { message: err instanceof Error ? err.message : String(err) }), { tone: "error" });
  }
}

export async function setVendorPolicyMode(
  vendor: string,
  mode: AccountRoutingMode,
  hosts: readonly CairnMachine[],
): Promise<void> {
  const host = hostConfig();
  const team = teamRecord();
  const data = bootstrapData();
  if (!host || !data) return;
  const held = accountsOnHosts(hosts, vendor);
  if (held.length === 0) return;

  const previousByHost = new Map<string, AccountRoutingMode | undefined>();
  for (const entry of held) {
    previousByHost.set(entry.host.id, entry.slot.routingMode);
  }
  const hostIds = new Set(previousByHost.keys());
  const beforeAuto = automaticSwitching();
  const nextAuto = mode !== "manual";
  const shouldSyncTeam = team !== null && beforeAuto !== null && beforeAuto !== nextAuto;

  showVendorRoutingMode(vendor, mode, hostIds);
  if (shouldSyncTeam) showTeamAutoSwitch(nextAuto);

  try {
    await Promise.all([
      ...held.map((entry) => setHostAccountRoutingMode(host, data.teamId, entry.host.id, vendor, mode)),
      ...(shouldSyncTeam && team
        ? [
            patchTeam(host, team.id, { automaticAccountSwitching: nextAuto }).then((saved) => {
              showTeamAutoSwitch(saved.automaticAccountSwitching ?? nextAuto);
            }),
          ]
        : []),
    ]);
  } catch (err) {
    for (const [machineId, prevMode] of previousByHost.entries()) {
      showVendorRoutingMode(vendor, prevMode, new Set([machineId]));
    }
    if (shouldSyncTeam && beforeAuto !== null) showTeamAutoSwitch(beforeAuto);
    showToast(t("storeSwitch.notSaved", { message: err instanceof Error ? err.message : String(err) }), { tone: "error" });
  }
}
