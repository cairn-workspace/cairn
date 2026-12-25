import { patchTeam } from "../api/cairn-client";
import { t } from "../i18n";
import { showToast } from "../lib/toast";
import { bootstrapData, hostConfig } from "./app-store";

const teamRecord = () => {
  const data = bootstrapData();
  return data?.teams?.find((team) => team.id === data.teamId) ?? null;
};

export function automaticSwitching(): boolean | null {
  return teamRecord()?.automaticAccountSwitching ?? null;
}

function show(on: boolean) {
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          teams: data.teams?.map((team) => (team.id === data.teamId ? { ...team, automaticAccountSwitching: on } : team)),
        }
      : data,
  );
}

export async function setAutomaticSwitching(on: boolean): Promise<void> {
  const host = hostConfig();
  const team = teamRecord();
  const before = automaticSwitching();
  if (!host || !team || before === null) return;
  show(on);
  try {
    const saved = await patchTeam(host, team.id, { automaticAccountSwitching: on });
    show(saved.automaticAccountSwitching ?? on);
  } catch (err) {
    show(before);
    showToast(t("storeSwitch.notSaved", { message: err instanceof Error ? err.message : String(err) }), { tone: "error" });
  }
}
