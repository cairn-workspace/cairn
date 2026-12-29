import { signal } from "nsh";
import {
  sendConversationMessage,
  sendOarInput,
  sendTodoMessage,
  startConversation,
} from "../../api/cairn-client";
import { type HostConfig, isReadyHostConfig, type MessageArrival } from "../../api/types";
import { t } from "../../i18n";
import { hostCacheKey } from "../../lib/offline-cache";
import { showToast } from "../../lib/toast";
import {
  createOnlineOutboxAutoFlusher,
  drainOutboxQueue,
  ONLINE_OUTBOX_BACKOFF_MS,
  extractCreatedConversationId,
  hasPendingOutboxItemsForScope,
  type OfflineOutboxItem,
  type OutboxScope,
  outboxItemsForScope,
  outboxScopeKey,
  readOfflineOutbox,
  rebindNewConversationScope,
  reconcileOutboxAfterRestart,
  writeOfflineOutbox,
} from "../../lib/offline-outbox";
import { connectionState, hostConfig } from "./state";

export const offlineOutbox = signal<OfflineOutboxItem[]>([]);

let hydrated = false;
const activeFlushes = new Map<string, { promise: Promise<void>; targeted: boolean }>();
const onlineAutoFlusher = createOnlineOutboxAutoFlusher<HostConfig>({
  isOnline: () => connectionState() === "connected",
  hasOfflineItems: (hostKey) => offlineOutbox().some((i) => i.hostKey === hostKey && i.status === "offline"),
  flush: (host) => flushOfflineOutboxForHost(host),
  backoffMs: ONLINE_OUTBOX_BACKOFF_MS,
});
let onFlushedItemCallback: ((item: OfflineOutboxItem) => void) | null = null;
let onWithdrawnItemCallback: ((item: OfflineOutboxItem) => void) | null = null;

export function setOutboxFlushedCallback(cb: (item: OfflineOutboxItem) => void) {
  onFlushedItemCallback = cb;
}

export function setOutboxWithdrawnCallback(cb: (item: OfflineOutboxItem) => void) {
  onWithdrawnItemCallback = cb;
}

export function hasPendingOutboxForScope(host: Pick<HostConfig, "url" | "source">, scope: OutboxScope): boolean {
  return hasPendingOutboxItemsForScope(offlineOutbox(), hostCacheKey(host), outboxScopeKey(scope));
}

function updateOutbox(next: OfflineOutboxItem[]) {
  offlineOutbox.set(next);
  void writeOfflineOutbox(next);
}

export async function hydrateOfflineOutbox(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  const loaded = reconcileOutboxAfterRestart(await readOfflineOutbox());
  if (loaded.length > 0) {
    const existingIds = new Set(offlineOutbox().map((i) => i.clientMessageId));
    const merged = [...loaded.filter((i) => !existingIds.has(i.clientMessageId)), ...offlineOutbox()];
    offlineOutbox.set(merged);
  }
}

export function enqueueOfflineMessage(input: {
  host: Pick<HostConfig, "url" | "source">;
  clientMessageId: string;
  scope: OutboxScope;
  content: string;
  arrival?: MessageArrival;
  replyUiContext?: string;
  deferQuestions?: boolean;
  createdAt?: number;
  noteIds?: readonly string[];
  error?: string | null;
}): OfflineOutboxItem {
  const hostKey = hostCacheKey(input.host);
  const scopeKey = outboxScopeKey(input.scope);
  const item: OfflineOutboxItem = {
    clientMessageId: input.clientMessageId,
    hostKey,
    scopeKey,
    scope: input.scope,
    content: input.content,
    ...(input.arrival ? { arrival: input.arrival } : {}),
    ...(input.replyUiContext ? { replyUiContext: input.replyUiContext } : {}),
    ...(input.deferQuestions === true ? { deferQuestions: true } : {}),
    ...(input.noteIds && input.noteIds.length > 0 ? { noteIds: [...input.noteIds] } : {}),
    createdAt: input.createdAt ?? Date.now(),
    status: "offline",
    error: input.error?.trim() ? input.error.trim() : null,
  };
  const next = [...offlineOutbox().filter((i) => i.clientMessageId !== item.clientMessageId), item];
  updateOutbox(next);
  if (connectionState() === "connected") {
    const activeHost = hostConfig();
    const flushHost =
      activeHost && hostCacheKey(activeHost) === hostKey && isReadyHostConfig(activeHost)
        ? activeHost
        : isReadyHostConfig(input.host as HostConfig)
          ? (input.host as HostConfig)
          : null;
    if (flushHost) onlineAutoFlusher.schedule(hostKey, flushHost);
  }
  return item;
}

export function withdrawOfflineMessage(clientMessageId: string): void {
  const removed = offlineOutbox().find((i) => i.clientMessageId === clientMessageId);
  if (!removed || removed.status === "sending") return;
  const remaining = offlineOutbox().filter((i) => i.clientMessageId !== clientMessageId);
  updateOutbox(remaining);
  if (!remaining.some((i) => i.hostKey === removed.hostKey && i.status === "offline")) {
    onlineAutoFlusher.cancel(removed.hostKey);
  }
  onWithdrawnItemCallback?.(removed);
}

export function outboxForConversation(
  host: Pick<HostConfig, "url" | "source"> | null,
  conversationId: string | null,
  projectId: string | null,
  teamId: string | null,
): OfflineOutboxItem[] {
  if (!host || !teamId) return [];
  const scopeKey = outboxScopeKey({ kind: "conversation", conversationId, projectId, teamId });
  return outboxItemsForScope(offlineOutbox(), hostCacheKey(host), scopeKey);
}

export function outboxForWorker(
  host: Pick<HostConfig, "url" | "source"> | null,
  todoId: string | null,
): OfflineOutboxItem[] {
  if (!host || !todoId) return [];
  const scopeKey = outboxScopeKey({ kind: "worker", todoId, oarSessionId: null });
  return outboxItemsForScope(offlineOutbox(), hostCacheKey(host), scopeKey);
}

async function deliverOutboxItem(host: HostConfig, item: OfflineOutboxItem): Promise<void> {
  if (item.scope.kind === "worker") {
    if (item.scope.oarSessionId) {
      await sendOarInput(host, item.scope.oarSessionId, item.content, item.clientMessageId, item.arrival);
    } else {
      await sendTodoMessage(host, item.scope.todoId, item.content, item.clientMessageId);
    }
    onFlushedItemCallback?.(item);
    return;
  }
  const message = {
    content: item.content,
    clientMessageId: item.clientMessageId,
    projectId: item.scope.projectId,
    ...(item.arrival ? { arrival: item.arrival } : {}),
    ...(item.replyUiContext ? { replyUiContext: item.replyUiContext } : {}),
    ...(item.deferQuestions === true ? { deferQuestions: true } : {}),
  };
  if (item.scope.conversationId) {
    await sendConversationMessage(host, item.scope.conversationId, message);
  } else {
    const response = await startConversation(host, item.scope.teamId, message);
    const createdId = extractCreatedConversationId(response);
    if (createdId) {
      updateOutbox(rebindNewConversationScope(offlineOutbox(), item.hostKey, item.scopeKey, createdId));
    }
  }
  onFlushedItemCallback?.(item);
}

export function flushOfflineOutboxForHost(host: HostConfig, onlyClientMessageId?: string): Promise<void> {
  const hostKey = hostCacheKey(host);
  const existing = activeFlushes.get(hostKey);
  if (existing && !onlyClientMessageId && !existing.targeted) return existing.promise;
  const run = (existing?.promise ?? Promise.resolve()).then(async () => {
    await hydrateOfflineOutbox();
    await drainOutboxQueue({
      hostKey,
      getItems: () => offlineOutbox(),
      setItems: updateOutbox,
      sendItem: (item) => deliverOutboxItem(host, item),
      onlyClientMessageId,
      onItemFailed: (_item, message) => {
        const trimmed = message.trim();
        showToast(trimmed ? t("storeOar.sendFailed", { message: trimmed }) : t("attachments.sendFailedOffline"), {
          tone: "error",
        });
      },
    });
  });
  const entry = {
    promise: run.finally(() => {
      if (activeFlushes.get(hostKey) === entry) activeFlushes.delete(hostKey);
    }),
    targeted: Boolean(onlyClientMessageId),
  };
  activeFlushes.set(hostKey, entry);
  return entry.promise;
}

export async function retryOfflineMessage(clientMessageId: string): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  const existing = offlineOutbox().find((i) => i.clientMessageId === clientMessageId);
  if (!existing || existing.status === "sending") return;
  updateOutbox(
    offlineOutbox().map((i) =>
      i.clientMessageId === clientMessageId ? { ...i, status: "offline", error: null } : i,
    ),
  );
  await flushOfflineOutboxForHost(host, clientMessageId);
}

export async function clearHostOutbox(hostKey: string): Promise<void> {
  if (!hostKey) return;
  await hydrateOfflineOutbox();
  const next = offlineOutbox().filter((item) => item.hostKey !== hostKey);
  onlineAutoFlusher.cancel(hostKey);
  if (next.length !== offlineOutbox().length) updateOutbox(next);
}
