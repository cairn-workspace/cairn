import { Storage } from "nsh";
import type { MessageArrival } from "../api/types";
import { isUnreachableError, RequestError } from "./request-error";
import { STORAGE_KEYS } from "./storage-keys";

export type OutboxScope =
  | { kind: "conversation"; conversationId: string | null; projectId: string | null; teamId: string }
  | { kind: "worker"; todoId: string; oarSessionId: string | null };

export type OutboxItemStatus = "offline" | "sending" | "failed";

export interface OfflineOutboxItem {
  clientMessageId: string;
  hostKey: string;
  scopeKey: string;
  scope: OutboxScope;
  content: string;
  arrival?: MessageArrival;
  replyUiContext?: string;
  deferQuestions?: boolean;
  createdAt: number;
  status: OutboxItemStatus;
  error?: string | null;
  noteIds?: readonly string[];
}

export interface OutboxStorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}

const MAX_OUTBOX_ITEMS = 100;

export function outboxScopeKey(scope: OutboxScope): string {
  if (scope.kind === "worker") return `worker:${scope.todoId}`;
  return `conv:${scope.conversationId ?? `new:${scope.projectId ?? "coordinator"}`}`;
}

export function isOfflineRetryableError(err: unknown): boolean {
  if (isUnreachableError(err)) return true;
  if (err instanceof TypeError) return true;
  if (err instanceof RequestError && (err.status === 502 || err.status === 503 || err.status === 504)) return true;
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return true;
  }
  return false;
}

export function extractCreatedConversationId(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const payload = response as {
    thread?: { id?: unknown };
    conversation?: { id?: unknown };
    message?: { conversationId?: unknown };
    conversationId?: unknown;
  };
  for (const candidate of [payload.thread?.id, payload.conversation?.id, payload.message?.conversationId, payload.conversationId]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

export function rebindNewConversationScope(
  items: readonly OfflineOutboxItem[],
  hostKey: string,
  oldScopeKey: string,
  conversationId: string,
): OfflineOutboxItem[] {
  return items.map((item) => {
    if (
      item.hostKey !== hostKey ||
      item.scopeKey !== oldScopeKey ||
      item.scope.kind !== "conversation" ||
      item.scope.conversationId !== null
    ) {
      return item;
    }
    const nextScope: OutboxScope = { ...item.scope, conversationId };
    return {
      ...item,
      scope: nextScope,
      scopeKey: outboxScopeKey(nextScope),
    };
  });
}

export function hasPendingOutboxItemsForScope(
  items: readonly OfflineOutboxItem[],
  hostKey: string,
  scopeKey: string,
): boolean {
  return items.some(
    (item) => item.hostKey === hostKey && item.scopeKey === scopeKey && (item.status === "offline" || item.status === "sending"),
  );
}

export function isPermanentClientError(err: unknown): boolean {
  if (!(err instanceof RequestError)) return false;
  return err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408 && err.status !== 429;
}

export function reconcileOutboxAfterRestart(items: readonly OfflineOutboxItem[]): OfflineOutboxItem[] {
  return items.map((item) => (item.status === "sending" ? { ...item, status: "offline" } : item));
}

export function outboxItemsForScope(
  items: readonly OfflineOutboxItem[],
  hostKey: string,
  scopeKey: string,
): OfflineOutboxItem[] {
  return items
    .filter((item) => item.hostKey === hostKey && item.scopeKey === scopeKey)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function readOfflineOutbox(storage: OutboxStorageAdapter = Storage): Promise<OfflineOutboxItem[]> {
  try {
    const raw = await storage.getItem(STORAGE_KEYS.OFFLINE_OUTBOX);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is OfflineOutboxItem =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as OfflineOutboxItem).clientMessageId === "string" &&
        typeof (entry as OfflineOutboxItem).hostKey === "string" &&
        typeof (entry as OfflineOutboxItem).scopeKey === "string" &&
        typeof (entry as OfflineOutboxItem).content === "string",
    );
  } catch {
    return [];
  }
}

export async function writeOfflineOutbox(
  items: readonly OfflineOutboxItem[],
  storage: OutboxStorageAdapter = Storage,
): Promise<void> {
  const bounded = items.slice(-MAX_OUTBOX_ITEMS);
  await storage.setItem(STORAGE_KEYS.OFFLINE_OUTBOX, JSON.stringify(bounded)).catch(() => {});
}

export interface DrainOutboxOptions {
  hostKey: string;
  getItems: () => readonly OfflineOutboxItem[];
  setItems: (next: OfflineOutboxItem[]) => void;
  sendItem: (item: OfflineOutboxItem) => Promise<void>;
  onlyClientMessageId?: string;
  onItemFailed?: (item: OfflineOutboxItem, message: string, permanent: boolean) => void;
}

export async function drainOutboxQueue(opts: DrainOutboxOptions): Promise<void> {
  while (true) {
    const current = opts
      .getItems()
      .filter(
        (item) =>
          item.hostKey === opts.hostKey &&
          item.status === "offline" &&
          (!opts.onlyClientMessageId || item.clientMessageId === opts.onlyClientMessageId),
      )
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!current) break;

    opts.setItems(
      opts.getItems().map((i) =>
        i.clientMessageId === current.clientMessageId ? { ...i, status: "sending", error: null } : i,
      ),
    );

    try {
      await opts.sendItem(current);
      opts.setItems(opts.getItems().filter((i) => i.clientMessageId !== current.clientMessageId));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isPermanentClientError(err)) {
        opts.setItems(
          opts.getItems().map((i) =>
            i.clientMessageId === current.clientMessageId ? { ...i, status: "failed", error: message } : i,
          ),
        );
        opts.onItemFailed?.(current, message, true);
        continue;
      }
      const retryError = message.trim() || null;
      opts.setItems(
        opts.getItems().map((i) =>
          i.clientMessageId === current.clientMessageId ? { ...i, status: "offline", error: retryError } : i,
        ),
      );
      if (opts.onlyClientMessageId) {
        opts.onItemFailed?.(current, message, false);
      }
      break;
    }
  }
}

export const ONLINE_OUTBOX_BACKOFF_MS = [2_000, 5_000, 15_000] as const;

export interface OnlineOutboxAutoFlusherOptions<H> {
  isOnline: () => boolean;
  hasOfflineItems: (hostKey: string) => boolean;
  flush: (host: H) => Promise<void>;
  backoffMs?: readonly number[];
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function createOnlineOutboxAutoFlusher<H>(opts: OnlineOutboxAutoFlusherOptions<H>) {
  const delays = opts.backoffMs ?? ONLINE_OUTBOX_BACKOFF_MS;
  const setTimerFn = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimerFn = opts.clearTimer ?? ((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const cancel = (hostKey: string) => {
    const handle = timers.get(hostKey);
    if (handle !== undefined) {
      clearTimerFn(handle);
      timers.delete(hostKey);
    }
  };

  const scheduleAttempt = (hostKey: string, host: H, attempt: number) => {
    if (attempt >= delays.length) return;
    if (!opts.isOnline() || !opts.hasOfflineItems(hostKey)) return;
    if (timers.has(hostKey)) return;
    const delayMs = delays[attempt];
    if (delayMs === undefined) return;
    const handle = setTimerFn(() => {
      timers.delete(hostKey);
      if (!opts.isOnline() || !opts.hasOfflineItems(hostKey)) return;
      void opts.flush(host).finally(() => {
        if (opts.isOnline() && opts.hasOfflineItems(hostKey)) {
          scheduleAttempt(hostKey, host, attempt + 1);
        }
      });
    }, delayMs);
    timers.set(hostKey, handle);
  };

  return {
    schedule: (hostKey: string, host: H) => scheduleAttempt(hostKey, host, 0),
    cancel,
  };
}
