import { Storage } from "nsh";
import type { ActiveView, CairnBootstrap, CairnMessage, HostConfig } from "../api/types";
import { STORAGE_KEYS } from "./storage-keys";

const BOOTSTRAP_KEY = STORAGE_KEYS.CACHE_BOOTSTRAP;
const MESSAGES_KEY = STORAGE_KEYS.CACHE_MESSAGES;
const ACTIVE_VIEW_KEY = STORAGE_KEYS.ACTIVE_VIEW;
const OPEN_TASK_KEY = STORAGE_KEYS.OPEN_TASK;
const MAX_CACHED_CONVERSATIONS = 20;

type CachedMessages = { conversationId: string; messages: CairnMessage[] }[];

export function hostCacheKey(host: Pick<HostConfig, "url" | "source">): string {
  return host.source === "this-computer" ? "this-computer" : host.url;
}

export function reconcileActiveView(saved: ActiveView | null | undefined, data: CairnBootstrap): ActiveView {
  if (!saved || saved.kind === "coordinator") return { kind: "coordinator" };
  if (saved.kind === "project") {
    return data.projects.some((p) => p.id === saved.projectId) ? saved : { kind: "coordinator" };
  }
  if (saved.kind === "worker") {
    const todo = data.todos.find((t) => t.id === saved.todoId && !t.archivedAt);
    if (!todo) return { kind: "coordinator" };
    return { kind: "worker", todoId: todo.id, projectId: todo.projectId ?? saved.projectId ?? null };
  }
  return { kind: "coordinator" };
}

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await Storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function readCachedBootstrap(cacheKey: string, fallbackUrl?: string): Promise<CairnBootstrap | null> {
  const cached = await readJson<{ cacheKey?: string; hostUrl?: string; data: CairnBootstrap }>(BOOTSTRAP_KEY);
  if (!cached) return null;
  if (cached.cacheKey === cacheKey || cached.hostUrl === cacheKey) return cached.data;
  if (fallbackUrl && cached.hostUrl === fallbackUrl) return cached.data;
  return null;
}

export function writeCachedBootstrap(cacheKey: string, data: CairnBootstrap) {
  void Storage.setItem(BOOTSTRAP_KEY, JSON.stringify({ cacheKey, hostUrl: cacheKey, data })).catch(() => {});
}

export async function readSavedActiveView(cacheKey: string): Promise<ActiveView | null> {
  const saved = await readJson<{ cacheKey?: string; view?: ActiveView }>(ACTIVE_VIEW_KEY);
  if (!saved || saved.cacheKey !== cacheKey || !saved.view) return null;
  const v = saved.view;
  if (v.kind === "coordinator") return v;
  if (v.kind === "project" && typeof v.projectId === "string" && v.projectId) return v;
  if (v.kind === "worker" && typeof v.todoId === "string" && v.todoId) return v;
  return null;
}

export function writeSavedActiveView(cacheKey: string, view: ActiveView) {
  void Storage.setItem(ACTIVE_VIEW_KEY, JSON.stringify({ cacheKey, view })).catch(() => {});
}

export async function readOpenTask(cacheKey: string): Promise<string | null> {
  const saved = await readJson<{ cacheKey?: string; todoId?: string | null }>(OPEN_TASK_KEY);
  return saved?.cacheKey === cacheKey ? (saved.todoId ?? null) : null;
}

export function writeOpenTask(cacheKey: string, todoId: string | null) {
  void Storage.setItem(OPEN_TASK_KEY, JSON.stringify({ cacheKey, todoId })).catch(() => {});
}

export async function readCachedMessages(conversationId: string): Promise<CairnMessage[] | null> {
  const all = await readJson<CachedMessages>(MESSAGES_KEY);
  return all?.find((c) => c.conversationId === conversationId)?.messages ?? null;
}

export async function writeCachedMessages(conversationId: string, messages: CairnMessage[]) {
  const all = (await readJson<CachedMessages>(MESSAGES_KEY)) ?? [];
  const next = [{ conversationId, messages }, ...all.filter((c) => c.conversationId !== conversationId)];
  await Storage.setItem(MESSAGES_KEY, JSON.stringify(next.slice(0, MAX_CACHED_CONVERSATIONS))).catch(() => {});
}
