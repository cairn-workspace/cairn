import { signal, Storage } from "nsh";
import { STORAGE_KEYS } from "../../lib/storage-keys";

export interface RecentModel {
  provider: string;
  modelId: string;
  label: string;
}

const RECENT_MODELS_KEY = STORAGE_KEYS.RECENT_MODELS;

const RECENT_MODELS_MAX = 3;

export const recentModels = signal<RecentModel[]>([]);

export async function loadRecentModels() {
  try {
    const parsed: unknown = JSON.parse((await Storage.getItem(RECENT_MODELS_KEY)) ?? "[]");
    if (Array.isArray(parsed)) {
      recentModels.set(
        parsed.filter(
          (m): m is RecentModel =>
            typeof m?.provider === "string" && typeof m?.modelId === "string" && typeof m?.label === "string",
        ),
      );
    }
  } catch {
    recentModels.set([]);
  }
}

export function rememberRecentModel(model: RecentModel) {
  const next = [
    model,
    ...recentModels().filter((m) => !(m.provider === model.provider && m.modelId === model.modelId)),
  ].slice(0, RECENT_MODELS_MAX);
  recentModels.set(next);
  void Storage.setItem(RECENT_MODELS_KEY, JSON.stringify(next)).catch(() => {});
}
