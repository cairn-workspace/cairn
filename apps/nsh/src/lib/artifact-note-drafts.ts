import { Storage } from "nsh";
import type { ArtifactNoteAnchor, ArtifactNoteRoute } from "../../../../packages/shared/src/protocol/artifact-note";
import { STORAGE_KEYS } from "./storage-keys";

interface ArtifactNoteDraftStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

export interface PersistedArtifactNoteDraft {
  id: string;
  scopeKey: string;
  fileName: string;
  versionLabel: string | null;
  n: number;
  anchor: ArtifactNoteAnchor;
  body: string;
  route: ArtifactNoteRoute;
  createdAt: number;
  home?: string;
  error?: string;
  cropDataUrl: string;
}

const MAX_PERSISTED_NOTE_DRAFTS = 40;

function draftsKey(hostKey: string): string {
  return STORAGE_KEYS.ARTIFACT_NOTE_DRAFTS_PREFIX + encodeURIComponent(hostKey);
}

function isPersistedDraft(value: unknown): value is PersistedArtifactNoteDraft {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<PersistedArtifactNoteDraft>;
  return (
    typeof v.id === "string" &&
    typeof v.scopeKey === "string" &&
    typeof v.fileName === "string" &&
    (v.versionLabel === null || typeof v.versionLabel === "string") &&
    typeof v.n === "number" &&
    typeof v.body === "string" &&
    typeof v.createdAt === "number" &&
    typeof v.cropDataUrl === "string" &&
    v.cropDataUrl.length > 0 &&
    Boolean(v.anchor && typeof v.anchor === "object") &&
    Boolean(v.route && typeof v.route === "object")
  );
}

export async function readPersistedArtifactNoteDrafts(
  hostKey: string,
  storage: ArtifactNoteDraftStorageAdapter = Storage,
): Promise<PersistedArtifactNoteDraft[]> {
  if (!hostKey) return [];
  try {
    const raw = await storage.getItem(draftsKey(hostKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPersistedDraft).slice(0, MAX_PERSISTED_NOTE_DRAFTS);
  } catch {
    return [];
  }
}

export async function writePersistedArtifactNoteDrafts(
  hostKey: string,
  drafts: readonly PersistedArtifactNoteDraft[],
  storage: ArtifactNoteDraftStorageAdapter = Storage,
): Promise<void> {
  if (!hostKey) return;
  const bounded = drafts.filter(isPersistedDraft).slice(0, MAX_PERSISTED_NOTE_DRAFTS);
  if (bounded.length === 0) {
    await storage.removeItem(draftsKey(hostKey)).catch(() => {});
    return;
  }
  await storage.setItem(draftsKey(hostKey), JSON.stringify(bounded)).catch(() => {});
}

export async function clearPersistedArtifactNoteDrafts(
  hostKey: string,
  storage: ArtifactNoteDraftStorageAdapter = Storage,
): Promise<void> {
  if (!hostKey) return;
  await storage.removeItem(draftsKey(hostKey)).catch(() => {});
}
