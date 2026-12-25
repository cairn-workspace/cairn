import type { CairnMemory } from "../api/types";
import { loadMemories, memories, removeMemory } from "../store/app-store";
import type { WorkStep } from "./work-trace";

export interface RememberedMemoryMeta {
  memoryId: string | null;
  path: string | null;
  preview: string;
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function nonEmptyString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function summarizeMemoryText(raw: string): string {
  const parts = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+)/, "").trim())
    .filter(Boolean);
  const joined = parts.join(" · ").replace(/\s+/g, " ").trim();
  if (joined.length <= 72) return joined;
  return `${joined.slice(0, 71).trimEnd()}…`;
}

export function isRememberedStep(step: WorkStep): boolean {
  if (step.kind !== "tool" || step.title !== "Remembered") return false;
  const inputObj = parseJsonObject(step.input);
  if (inputObj.op === "delete") return false;
  const detailObj = parseJsonObject(step.detail);
  if (detailObj.deleted === true) return false;
  return true;
}

export function rememberedMetaOf(step: WorkStep): RememberedMemoryMeta | null {
  if (!isRememberedStep(step) || step.status !== "done") return null;
  const inputObj = parseJsonObject(step.input);
  const detailObj = parseJsonObject(step.detail);
  const memoryId = nonEmptyString(detailObj.memoryId, detailObj.id);
  const path = nonEmptyString(detailObj.path, inputObj.path, step.command);
  const rawPreview = nonEmptyString(
    inputObj.text,
    inputObj.newText,
    inputObj.content,
    inputObj.title,
    inputObj.summary,
    inputObj.fact,
    step.description,
  );
  const preview = rawPreview ? summarizeMemoryText(rawPreview) : (path ?? "");
  return { memoryId, path, preview };
}

function normalizeMemoryPath(value: string): string {
  return value.trim().replace(/^\.?\//, "").toLowerCase();
}

export function resolveRememberedMemoryId(
  meta: RememberedMemoryMeta,
  list: readonly CairnMemory[],
): string | null {
  if (meta.memoryId) return meta.memoryId;
  if (!meta.path) return null;
  const needle = normalizeMemoryPath(meta.path);
  for (const item of list) {
    const candidates = [item.path, item.title, item.name].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    for (const c of candidates) {
      const norm = normalizeMemoryPath(c);
      if (norm === needle || norm.endsWith(`/${needle}`) || needle.endsWith(`/${norm}`)) {
        return item.id;
      }
    }
  }
  return null;
}

export async function undoRememberedMemory(meta: RememberedMemoryMeta): Promise<boolean> {
  let targetId = resolveRememberedMemoryId(meta, memories());
  if (!targetId) {
    await loadMemories();
    targetId = resolveRememberedMemoryId(meta, memories());
  }
  if (!targetId) return false;
  return removeMemory(targetId);
}
