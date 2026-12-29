import { Storage } from "nsh";
import type { ActiveView, CairnBootstrap, CairnMessage, CairnTodo, HostConfig } from "../api/types";
import { clearPersistedArtifactNoteDrafts } from "./artifact-note-drafts";
import { STORAGE_KEYS } from "./storage-keys";

interface CacheStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

const BOOTSTRAP_KEY = STORAGE_KEYS.CACHE_BOOTSTRAP;
const MESSAGES_KEY = STORAGE_KEYS.CACHE_MESSAGES;
const ACTIVE_VIEW_KEY = STORAGE_KEYS.ACTIVE_VIEW;
const DEFAULT_HOST_KEY = "default";
const OPEN_TASK_KEY = STORAGE_KEYS.OPEN_TASK;

const MAX_CACHED_CONVERSATIONS = 60;
const MAX_CACHED_TODO_DETAILS = 80;

type LegacyCachedMessages = { conversationId: string; messages: CairnMessage[] }[];

const enc = (value: string): string => encodeURIComponent(value);
const bootstrapKeyOf = (hostKey: string): string => STORAGE_KEYS.CACHE_BOOTSTRAP_PREFIX + enc(hostKey);
const activeViewKeyOf = (hostKey: string): string => STORAGE_KEYS.ACTIVE_VIEW_PREFIX + enc(hostKey);
const msgIndexKeyOf = (hostKey: string): string => STORAGE_KEYS.CACHE_MESSAGES_INDEX_PREFIX + enc(hostKey);
const msgItemKeyOf = (hostKey: string, convId: string): string =>
  STORAGE_KEYS.CACHE_MESSAGE_ITEM_PREFIX + enc(hostKey) + "." + enc(convId);
const todoIndexKeyOf = (hostKey: string): string => STORAGE_KEYS.CACHE_TODO_DETAILS_INDEX_PREFIX + enc(hostKey);
const todoItemKeyOf = (hostKey: string, todoId: string): string =>
  STORAGE_KEYS.CACHE_TODO_DETAIL_ITEM_PREFIX + enc(hostKey) + "." + enc(todoId);

export function hostCacheKey(host: { url: string | null; source: string }): string {
  return host.source === "this-computer" ? "this-computer" : (host.url ?? "");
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

function hasNonEmptySpec(todo: Pick<CairnTodo, "spec"> | null | undefined): boolean {
  return typeof todo?.spec === "string" && todo.spec.length > 0;
}

function specStillCurrent(cached: Pick<CairnTodo, "v">, incoming: Pick<CairnTodo, "v">): boolean {
  if (typeof incoming.v !== "number") return true;
  return cached.v === incoming.v;
}

export function preserveBootstrapHydratedDetails(
  current: CairnBootstrap | null | undefined,
  incoming: CairnBootstrap,
): CairnBootstrap {
  if (!current) return incoming;
  const currentList = [...current.todos, ...(current.archivedTodos ?? [])];
  if (currentList.length === 0) return incoming;
  const currentById = new Map(currentList.map((todo) => [todo.id, todo]));
  let changed = false;
  const hydrate = (todo: CairnTodo): CairnTodo => {
    if (hasNonEmptySpec(todo)) return todo;
    const saved = currentById.get(todo.id);
    if (!saved || !hasNonEmptySpec(saved) || !specStillCurrent(saved, todo)) return todo;
    changed = true;
    return { ...todo, spec: saved.spec as string };
  };
  const nextTodos = incoming.todos.map(hydrate);
  const nextArchived = incoming.archivedTodos?.map(hydrate);
  if (!changed) return incoming;
  return nextArchived ? { ...incoming, todos: nextTodos, archivedTodos: nextArchived } : { ...incoming, todos: nextTodos };
}

async function readJson<T>(key: string, storage: CacheStorageAdapter = Storage): Promise<T | null> {
  try {
    const raw = await storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

async function updateLruIndex(
  indexKey: string,
  itemId: string,
  maxItems: number,
  itemKeyFor: (id: string) => string,
  storage: CacheStorageAdapter,
): Promise<void> {
  const existing = (await readJson<string[]>(indexKey, storage)) ?? [];
  const deduped = [itemId, ...existing.filter((id) => typeof id === "string" && id !== itemId)];
  const kept = deduped.slice(0, maxItems);
  const evicted = deduped.slice(maxItems);
  await storage.setItem(indexKey, JSON.stringify(kept)).catch(() => {});
  for (const oldId of evicted) {
    await storage.removeItem(itemKeyFor(oldId)).catch(() => {});
  }
}

async function readCachedTodoDetail(
  hostKey: string,
  todoId: string,
  storage: CacheStorageAdapter = Storage,
): Promise<CairnTodo | null> {
  if (!hostKey || !todoId) return null;
  return readJson<CairnTodo>(todoItemKeyOf(hostKey, todoId), storage);
}

async function writeCachedTodoDetail(
  hostKey: string,
  todo: CairnTodo,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  if (!hostKey || !todo.id) return;
  await storage.setItem(todoItemKeyOf(hostKey, todo.id), JSON.stringify(todo)).catch(() => {});
  await updateLruIndex(todoIndexKeyOf(hostKey), todo.id, MAX_CACHED_TODO_DETAILS, (id) => todoItemKeyOf(hostKey, id), storage);
}

export async function persistTodoDetail(
  hostKey: string,
  todo: CairnTodo,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  if (!hasNonEmptySpec(todo)) return;
  await writeCachedTodoDetail(hostKey, todo, storage);
}

async function mergeBootstrapWithTodoCache(
  hostKey: string,
  bootstrap: CairnBootstrap,
  storage: CacheStorageAdapter = Storage,
): Promise<CairnBootstrap> {
  const index = await readJson<string[]>(todoIndexKeyOf(hostKey), storage);
  if (!index || index.length === 0) return bootstrap;
  const cachedIds = new Set(index);
  const allIncoming = [...bootstrap.todos, ...(bootstrap.archivedTodos ?? [])];
  const incomingById = new Map(allIncoming.map((todo) => [todo.id, todo]));
  const missingSpecIds = allIncoming
    .filter((todo) => !hasNonEmptySpec(todo) && cachedIds.has(todo.id))
    .map((todo) => todo.id);
  if (missingSpecIds.length === 0) return bootstrap;
  const loaded = await Promise.all(missingSpecIds.map((id) => readCachedTodoDetail(hostKey, id, storage)));
  const specById = new Map<string, string>();
  for (const todo of loaded) {
    const incoming = todo ? incomingById.get(todo.id) : undefined;
    if (todo && incoming && hasNonEmptySpec(todo) && specStillCurrent(todo, incoming)) {
      specById.set(todo.id, todo.spec as string);
    }
  }
  if (specById.size === 0) return bootstrap;
  const attach = (todo: CairnTodo): CairnTodo => {
    const savedSpec = specById.get(todo.id);
    return savedSpec && !hasNonEmptySpec(todo) ? { ...todo, spec: savedSpec } : todo;
  };
  return {
    ...bootstrap,
    todos: bootstrap.todos.map(attach),
    ...(bootstrap.archivedTodos ? { archivedTodos: bootstrap.archivedTodos.map(attach) } : {}),
  };
}

export async function readCachedBootstrap(
  cacheKey: string,
  fallbackUrl?: string,
  storage: CacheStorageAdapter = Storage,
): Promise<CairnBootstrap | null> {
  const v2 = await readJson<{ cacheKey?: string; data?: CairnBootstrap }>(bootstrapKeyOf(cacheKey), storage);
  if (v2?.data) return mergeBootstrapWithTodoCache(cacheKey, v2.data, storage);
  const legacy = await readJson<{ cacheKey?: string; hostUrl?: string; data: CairnBootstrap }>(BOOTSTRAP_KEY, storage);
  if (!legacy?.data) return null;
  if (legacy.cacheKey === cacheKey || legacy.hostUrl === cacheKey || (fallbackUrl && legacy.hostUrl === fallbackUrl)) {
    return mergeBootstrapWithTodoCache(cacheKey, legacy.data, storage);
  }
  return null;
}

export async function writeCachedBootstrap(
  cacheKey: string,
  data: CairnBootstrap,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  const prev = await readJson<{ data?: CairnBootstrap }>(bootstrapKeyOf(cacheKey), storage);
  const merged = preserveBootstrapHydratedDetails(prev?.data, data);
  await storage.setItem(bootstrapKeyOf(cacheKey), JSON.stringify({ cacheKey, data: merged })).catch(() => {});
  for (const todo of [...merged.todos, ...(merged.archivedTodos ?? [])]) {
    if (hasNonEmptySpec(todo)) await writeCachedTodoDetail(cacheKey, todo, storage);
  }
}

function isValidActiveView(v: ActiveView | undefined): v is ActiveView {
  if (!v) return false;
  if (v.kind === "coordinator") return true;
  if (v.kind === "project" && typeof v.projectId === "string" && v.projectId.length > 0) return true;
  if (v.kind === "worker" && typeof v.todoId === "string" && v.todoId.length > 0) return true;
  return false;
}

export async function readSavedActiveView(
  cacheKey: string,
  storage: CacheStorageAdapter = Storage,
): Promise<ActiveView | null> {
  const v2 = await readJson<{ cacheKey?: string; view?: ActiveView }>(activeViewKeyOf(cacheKey), storage);
  if (v2 && v2.cacheKey === cacheKey && isValidActiveView(v2.view)) return v2.view;
  const legacy = await readJson<{ cacheKey?: string; view?: ActiveView }>(ACTIVE_VIEW_KEY, storage);
  if (legacy && legacy.cacheKey === cacheKey && isValidActiveView(legacy.view)) return legacy.view;
  return null;
}

export async function writeSavedActiveView(
  cacheKey: string,
  view: ActiveView,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  await storage.setItem(activeViewKeyOf(cacheKey), JSON.stringify({ cacheKey, view })).catch(() => {});
}

export async function readOpenTask(cacheKey: string): Promise<string | null> {
  const saved = await readJson<{ cacheKey?: string; todoId?: string | null }>(OPEN_TASK_KEY);
  return saved?.cacheKey === cacheKey ? (saved.todoId ?? null) : null;
}

export function writeOpenTask(cacheKey: string, todoId: string | null) {
  void Storage.setItem(OPEN_TASK_KEY, JSON.stringify({ cacheKey, todoId })).catch(() => {});
}

export async function readCachedMessages(
  conversationId: string,
  hostKey = DEFAULT_HOST_KEY,
  storage: CacheStorageAdapter = Storage,
): Promise<CairnMessage[] | null> {
  if (!conversationId) return null;
  const v2 = await readJson<CairnMessage[]>(msgItemKeyOf(hostKey, conversationId), storage);
  if (Array.isArray(v2)) return v2;
  const legacy = await readJson<LegacyCachedMessages>(MESSAGES_KEY, storage);
  return legacy?.find((c) => c.conversationId === conversationId)?.messages ?? null;
}

export async function writeCachedMessages(
  conversationId: string,
  messages: CairnMessage[],
  hostKey = DEFAULT_HOST_KEY,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  if (!conversationId) return;
  await storage.setItem(msgItemKeyOf(hostKey, conversationId), JSON.stringify(messages)).catch(() => {});
  await updateLruIndex(
    msgIndexKeyOf(hostKey),
    conversationId,
    MAX_CACHED_CONVERSATIONS,
    (id) => msgItemKeyOf(hostKey, id),
    storage,
  );
}

export async function clearHostCache(
  hostKey: string,
  storage: CacheStorageAdapter = Storage,
): Promise<void> {
  if (!hostKey) return;
  const msgIds = (await readJson<string[]>(msgIndexKeyOf(hostKey), storage)) ?? [];
  const todoIds = (await readJson<string[]>(todoIndexKeyOf(hostKey), storage)) ?? [];
  const removals: Promise<void>[] = [
    storage.removeItem(bootstrapKeyOf(hostKey)).catch(() => {}),
    storage.removeItem(activeViewKeyOf(hostKey)).catch(() => {}),
    storage.removeItem(msgIndexKeyOf(hostKey)).catch(() => {}),
    storage.removeItem(todoIndexKeyOf(hostKey)).catch(() => {}),
    clearPersistedArtifactNoteDrafts(hostKey, storage),
    ...msgIds.map((id) => storage.removeItem(msgItemKeyOf(hostKey, id)).catch(() => {})),
    ...todoIds.map((id) => storage.removeItem(todoItemKeyOf(hostKey, id)).catch(() => {})),
  ];
  const legacyBoot = await readJson<{ cacheKey?: string; hostUrl?: string }>(BOOTSTRAP_KEY, storage);
  if (legacyBoot && (legacyBoot.cacheKey === hostKey || legacyBoot.hostUrl === hostKey)) {
    removals.push(storage.removeItem(BOOTSTRAP_KEY).catch(() => {}));
  }
  const legacyView = await readJson<{ cacheKey?: string }>(ACTIVE_VIEW_KEY, storage);
  if (legacyView && legacyView.cacheKey === hostKey) {
    removals.push(storage.removeItem(ACTIVE_VIEW_KEY).catch(() => {}));
  }
  await Promise.all(removals);
}
