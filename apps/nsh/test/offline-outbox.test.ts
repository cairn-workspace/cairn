import { describe, expect, test } from "nsh/test";
import {
  drainOutboxQueue,
  isOfflineRetryableError,
  isPermanentClientError,
  type OfflineOutboxItem,
  type OutboxStorageAdapter,
  outboxItemsForScope,
  outboxScopeKey,
  readOfflineOutbox,
  reconcileOutboxAfterRestart,
  writeOfflineOutbox,
} from "../src/lib/offline-outbox";
import { RequestError, unreachableError } from "../src/lib/request-error";

function createMemoryStorage(): OutboxStorageAdapter {
  const map = new Map<string, string>();
  return {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
  };
}

function makeItem(overrides: Partial<OfflineOutboxItem> = {}): OfflineOutboxItem {
  const scope = overrides.scope ?? {
    kind: "conversation" as const,
    conversationId: "conv-1",
    projectId: null,
    teamId: "team-1",
  };
  return {
    clientMessageId: overrides.clientMessageId ?? "cid-1",
    hostKey: overrides.hostKey ?? "https://host-a.test",
    scopeKey: overrides.scopeKey ?? outboxScopeKey(scope),
    scope,
    content: overrides.content ?? "hello offline",
    createdAt: overrides.createdAt ?? 1000,
    status: overrides.status ?? "offline",
    ...(overrides.arrival ? { arrival: overrides.arrival } : {}),
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
  };
}

describe("offline-outbox", () => {
  test("classifies unreachable vs permanent 4xx errors", () => {
    expect(isOfflineRetryableError(unreachableError("https://host.test"))).toBe(true);
    expect(isOfflineRetryableError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isOfflineRetryableError(new RequestError(400, "bad payload"))).toBe(false);

    expect(isPermanentClientError(new RequestError(400, "bad request"))).toBe(true);
    expect(isPermanentClientError(new RequestError(403, "forbidden"))).toBe(true);
    expect(isPermanentClientError(new RequestError(413, "too large"))).toBe(true);
    expect(isPermanentClientError(new RequestError(401, "expired"))).toBe(false);
    expect(isPermanentClientError(new RequestError(429, "rate limit"))).toBe(false);
    expect(isPermanentClientError(new RequestError(503, "unavailable"))).toBe(false);
    expect(isPermanentClientError(unreachableError("https://host.test"))).toBe(false);
  });

  test("persists items across restarts and resets in-flight sending items back to offline", async () => {
    const storage = createMemoryStorage();
    const saved = [
      makeItem({ clientMessageId: "cid-1", status: "sending", createdAt: 100 }),
      makeItem({ clientMessageId: "cid-2", status: "failed", error: "Message too long", createdAt: 200 }),
    ];
    await writeOfflineOutbox(saved, storage);
    const loaded = reconcileOutboxAfterRestart(await readOfflineOutbox(storage));
    expect(loaded.map((i) => [i.clientMessageId, i.status, i.error ?? null])).toEqual([
      ["cid-1", "offline", null],
      ["cid-2", "failed", "Message too long"],
    ]);
  });

  test("isolates items by host and scope in FIFO order", () => {
    const workerScope = { kind: "worker" as const, todoId: "todo-7", oarSessionId: "oar-7" };
    const convScope = { kind: "conversation" as const, conversationId: "conv-1", projectId: null, teamId: "team-1" };
    const items = [
      makeItem({ clientMessageId: "b", createdAt: 200, scope: convScope }),
      makeItem({ clientMessageId: "a", createdAt: 100, scope: convScope }),
      makeItem({ clientMessageId: "other-host", hostKey: "https://host-b.test", createdAt: 50, scope: convScope }),
      makeItem({ clientMessageId: "w1", createdAt: 150, scope: workerScope }),
    ];
    expect(
      outboxItemsForScope(items, "https://host-a.test", outboxScopeKey(convScope)).map((i) => i.clientMessageId),
    ).toEqual(["a", "b"]);
    expect(
      outboxItemsForScope(items, "https://host-a.test", outboxScopeKey(workerScope)).map((i) => i.clientMessageId),
    ).toEqual(["w1"]);
  });

  test("drains offline items FIFO with stable clientMessageId and stops on reconnect drop", async () => {
    let state: OfflineOutboxItem[] = [
      makeItem({ clientMessageId: "cid-2", content: "second", createdAt: 200 }),
      makeItem({ clientMessageId: "cid-1", content: "first", createdAt: 100 }),
      makeItem({ clientMessageId: "cid-3", content: "third", createdAt: 300 }),
    ];
    const sent: string[] = [];
    await drainOutboxQueue({
      hostKey: "https://host-a.test",
      getItems: () => state,
      setItems: (next) => {
        state = next;
      },
      sendItem: async (item) => {
        sent.push(item.clientMessageId);
        if (item.clientMessageId === "cid-2") {
          throw unreachableError("https://host-a.test");
        }
      },
    });
    expect(sent).toEqual(["cid-1", "cid-2"]);
    expect(state.map((i) => [i.clientMessageId, i.status])).toEqual([
      ["cid-2", "offline"],
      ["cid-3", "offline"],
    ]);
  });

  test("marks permanent 4xx rejections failed without blocking later items or auto-retrying", async () => {
    let state: OfflineOutboxItem[] = [
      makeItem({ clientMessageId: "cid-bad", content: "too large", createdAt: 100 }),
      makeItem({ clientMessageId: "cid-ok", content: "normal", createdAt: 200 }),
    ];
    const sent: string[] = [];
    await drainOutboxQueue({
      hostKey: "https://host-a.test",
      getItems: () => state,
      setItems: (next) => {
        state = next;
      },
      sendItem: async (item) => {
        sent.push(item.clientMessageId);
        if (item.clientMessageId === "cid-bad") {
          throw new RequestError(413, "Payload too large");
        }
      },
    });
    expect(sent).toEqual(["cid-bad", "cid-ok"]);
    expect(state.map((i) => [i.clientMessageId, i.status, i.error])).toEqual([
      ["cid-bad", "failed", "Payload too large"],
    ]);

    sent.length = 0;
    await drainOutboxQueue({
      hostKey: "https://host-a.test",
      getItems: () => state,
      setItems: (next) => {
        state = next;
      },
      sendItem: async (item) => {
        sent.push(item.clientMessageId);
      },
    });
    expect(sent).toEqual([]);
  });
});
