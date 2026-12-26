import { describe, expect, test } from "nsh/test";
import {
  drainOutboxQueue,
  extractCreatedConversationId,
  hasPendingOutboxItemsForScope,
  isOfflineRetryableError,
  isPermanentClientError,
  type OfflineOutboxItem,
  type OutboxStorageAdapter,
  outboxItemsForScope,
  outboxScopeKey,
  readOfflineOutbox,
  rebindNewConversationScope,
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
    ...(overrides.noteIds ? { noteIds: overrides.noteIds } : {}),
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

  test("classifies 502/503/504 gateway errors and abort/timeout errors as offline retryable", () => {
    expect(isOfflineRetryableError(new RequestError(502, "Bad Gateway"))).toBe(true);
    expect(isOfflineRetryableError(new RequestError(503, "Service Unavailable"))).toBe(true);
    expect(isOfflineRetryableError(new RequestError(504, "Gateway Timeout"))).toBe(true);
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    expect(isOfflineRetryableError(abortErr)).toBe(true);
    const timeoutErr = new Error("Request timed out");
    timeoutErr.name = "TimeoutError";
    expect(isOfflineRetryableError(timeoutErr)).toBe(true);
    expect(isOfflineRetryableError(new RequestError(500, "Internal Server Error"))).toBe(false);
    expect(isOfflineRetryableError(new RequestError(404, "Not Found"))).toBe(false);
  });

  test("extracts created conversationId and rebinds remaining blank-conversation items without splitting", async () => {
    expect(extractCreatedConversationId({ thread: { id: "conv-new-1" } })).toBe("conv-new-1");
    expect(extractCreatedConversationId({ conversation: { id: "conv-new-2" } })).toBe("conv-new-2");
    expect(extractCreatedConversationId({ message: { conversationId: "conv-new-3" } })).toBe("conv-new-3");
    expect(extractCreatedConversationId({})).toBe(null);

    const blankScope = { kind: "conversation" as const, conversationId: null, projectId: "proj-1", teamId: "team-1" };
    const otherProjScope = { kind: "conversation" as const, conversationId: null, projectId: "proj-2", teamId: "team-1" };
    let state: OfflineOutboxItem[] = [
      makeItem({ clientMessageId: "cid-1", content: "first", createdAt: 100, scope: blankScope }),
      makeItem({ clientMessageId: "cid-2", content: "second", createdAt: 200, scope: blankScope }),
      makeItem({ clientMessageId: "cid-other", content: "other project", createdAt: 300, scope: otherProjScope }),
    ];
    const started: string[] = [];
    const continued: Array<{ convId: string; cid: string }> = [];
    await drainOutboxQueue({
      hostKey: "https://host-a.test",
      getItems: () => state,
      setItems: (next) => {
        state = next;
      },
      sendItem: async (item) => {
        if (item.scope.kind === "conversation" && item.scope.conversationId === null) {
          started.push(item.clientMessageId);
          const created = item.scope.projectId === "proj-1" ? "conv-proj-1" : "conv-proj-2";
          state = rebindNewConversationScope(state, item.hostKey, item.scopeKey, created);
        } else if (item.scope.kind === "conversation" && item.scope.conversationId) {
          continued.push({ convId: item.scope.conversationId, cid: item.clientMessageId });
        }
      },
    });
    expect(started).toEqual(["cid-1", "cid-other"]);
    expect(continued).toEqual([{ convId: "conv-proj-1", cid: "cid-2" }]);
    expect(state).toEqual([]);
  });

  test("hasPendingOutboxItemsForScope detects offline/sending items and ignores failed items", () => {
    const scope = { kind: "conversation" as const, conversationId: "conv-1", projectId: null, teamId: "team-1" };
    const key = outboxScopeKey(scope);
    expect(hasPendingOutboxItemsForScope([], "https://host-a.test", key)).toBe(false);
    expect(
      hasPendingOutboxItemsForScope(
        [makeItem({ clientMessageId: "f1", status: "failed", scope })],
        "https://host-a.test",
        key,
      ),
    ).toBe(false);
    expect(
      hasPendingOutboxItemsForScope(
        [makeItem({ clientMessageId: "o1", status: "offline", scope })],
        "https://host-a.test",
        key,
      ),
    ).toBe(true);
    expect(
      hasPendingOutboxItemsForScope(
        [makeItem({ clientMessageId: "s1", status: "sending", scope })],
        "https://host-a.test",
        key,
      ),
    ).toBe(true);
  });

  test("preserves FIFO, single-conversation creation, note rollback, and restart invariants under randomized interleavings", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      let rng = seed * 2654435761;
      const nextRand = () => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        return rng / 0x100000000;
      };
      const hostKey = "https://host-a.test";
      const blankScope = { kind: "conversation" as const, conversationId: null, projectId: null, teamId: "team-1" };
      let state: OfflineOutboxItem[] = [];
      let activeConvId: string | null = null;
      let startCalls = 0;
      let seq = 0;
      const delivered: string[] = [];
      const withdrawn = new Set<string>();
      const leftNotes = new Set<string>();
      const expectedOrder: string[] = [];

      for (let step = 0; step < 20; step++) {
        const roll = nextRand();
        if (roll < 0.45) {
          seq += 1;
          const cid = `cid-${seed}-${seq}`;
          const noteId = `note-${seed}-${seq}`;
          const scope = activeConvId
            ? { kind: "conversation" as const, conversationId: activeConvId, projectId: null, teamId: "team-1" }
            : blankScope;
          state = [
            ...state,
            makeItem({
              clientMessageId: cid,
              hostKey,
              scope,
              scopeKey: outboxScopeKey(scope),
              content: `msg-${seq}`,
              createdAt: seq * 10,
              status: "offline",
              noteIds: [noteId],
            }),
          ];
          leftNotes.add(noteId);
          expectedOrder.push(cid);
        } else if (roll < 0.6 && state.length > 0) {
          const target = state[Math.floor(nextRand() * state.length)];
          if (target && target.status !== "sending") {
            state = state.filter((i) => i.clientMessageId !== target.clientMessageId);
            withdrawn.add(target.clientMessageId);
            for (const nid of target.noteIds ?? []) leftNotes.delete(nid);
          }
        } else if (roll < 0.72) {
          state = reconcileOutboxAfterRestart(state);
        } else {
          const failMode = nextRand();
          await drainOutboxQueue({
            hostKey,
            getItems: () => state,
            setItems: (next) => {
              state = next;
            },
            sendItem: async (item) => {
              if (failMode < 0.25) throw new RequestError(502, "Bad Gateway");
              if (failMode < 0.4) throw unreachableError(hostKey);
              if (item.scope.kind === "conversation" && item.scope.conversationId === null) {
                startCalls += 1;
                activeConvId = `conv-${seed}`;
                state = rebindNewConversationScope(state, item.hostKey, item.scopeKey, activeConvId);
              }
              delivered.push(item.clientMessageId);
            },
          });
        }
      }

      await drainOutboxQueue({
        hostKey,
        getItems: () => state,
        setItems: (next) => {
          state = next;
        },
        sendItem: async (item) => {
          if (item.scope.kind === "conversation" && item.scope.conversationId === null) {
            startCalls += 1;
            activeConvId = `conv-${seed}`;
            state = rebindNewConversationScope(state, item.hostKey, item.scopeKey, activeConvId);
          }
          delivered.push(item.clientMessageId);
        },
      });

      const remainingExpected = expectedOrder.filter((cid) => !withdrawn.has(cid));
      expect(delivered).toEqual(remainingExpected);
      expect(new Set(delivered).size).toBe(delivered.length);
      expect(startCalls).toBeLessThanOrEqual(1);
      expect(state).toEqual([]);
      for (const cid of withdrawn) {
        expect(delivered.includes(cid)).toBe(false);
      }
      expect(leftNotes.size).toBe(remainingExpected.length);
    }
  });
});
