import { signal, Storage } from "nsh";
import { EXPERIMENT_IDS, type ExperimentId } from "../lib/experiment-list";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { closeRightTab } from "./app-store/panels";
import { rightTabs } from "./app-store/state";
import { installedChannel, isDevelopmentBuild } from "./app-store/ui-state";

export type ExperimentChoices = Partial<Record<ExperimentId, boolean>>;

const choices = signal<ExperimentChoices>({});

export function parseExperimentChoices(raw: string | null): ExperimentChoices {
  if (!raw) return {};
  try {
    const stored = JSON.parse(raw) as Record<string, unknown> | null;
    return Object.fromEntries(EXPERIMENT_IDS.flatMap((id) => (typeof stored?.[id] === "boolean" ? [[id, stored[id]]] : [])));
  } catch {
    return {};
  }
}

export async function loadExperiments() {
  const stored = parseExperimentChoices(await Storage.getItem(STORAGE_KEYS.EXPERIMENTS).catch(() => null));
  choices.set({ ...stored, ...choices() });
}

export const experimentOn = (id: ExperimentId): boolean => choices()[id] ?? (isDevelopmentBuild() || installedChannel() === "canary");

export function setExperiment(id: ExperimentId, on: boolean) {
  const next = { ...choices(), [id]: on };
  choices.set(next);
  void Storage.setItem(STORAGE_KEYS.EXPERIMENTS, JSON.stringify(next)).catch(() => {});
  if (id === "mobileLive" && !on) for (const tab of rightTabs()) if (tab.kind === "mobile-live") closeRightTab(tab.id);
}
