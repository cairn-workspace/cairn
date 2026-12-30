import { describe, expect, test } from "nsh/test";
import { CONVERSATION_SEND_TIMEOUT_MS } from "../src/api/http";
import {
  createOnlineOutboxAutoFlusher,
  drainOutboxQueue,
  isOfflineRetryableError,
  ONLINE_OUTBOX_BACKOFF_MS,
  type OfflineOutboxItem,
  outboxScopeKey,
} from "../src/lib/offline-outbox";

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
    content: overrides.content ?? "hello online timeout",
    createdAt: overrides.createdAt ?? 1000,
    status: overrides.status ?? "offline",
    error: overrides.error ?? null,
  };
}

function createFakeClock() {
  let nextId = 1;
  const timers = new Map<number, { delayMs: number; fn: () => void }>();
  const scheduledDelays: number[] = [];
  return {
    scheduledDelays,
    pendingCount: () => timers.size,
    setTimer: (fn: () => void, delayMs: number) => {
      const id = nextId++;
      scheduledDelays.push(delayMs);
      timers.set(id, { delayMs, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    },
    runNext: async () => {
      const first = timers.entries().next().value;
      if (!first) return false;
      const [id, entry] = first;
      timers.delete(id);
      entry.fn();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    },
  };
}

describe("online outbox auto-flush and timeout surfacing", () => {
  test("tightens conversations.send timeout to 15s and preserves retryable error message during drain", async () => {
    expect(CONVERSATION_SEND_TIMEOUT_MS).toBe(15_000);

    const timeoutErr = new Error("Request timed out after 15s (/api/conversations/conv-1/messages)");
    timeoutErr.name = "TimeoutError";
    expect(isOfflineRetryableError(timeoutErr)).toBe(true);

    let items: OfflineOutboxItem[] = [makeItem({ error: null })];
    await drainOutboxQueue({
      hostKey: "https://host-a.test",
      getItems: () => items,
      setItems: (next) => {
        items = next;
      },
      sendItem: async () => {
        throw timeoutErr;
      },
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe("offline");
    expect(items[0]?.error).toBe("Request timed out after 15s (/api/conversations/conv-1/messages)");
  });

  test("auto-flushes an online-but-timed-out message with bounded exponential backoff without reconnect or manual retry", async () => {
    const clock = createFakeClock();
    const timeoutErr = new Error("Request timed out after 15s (/api/conversations/conv-1/messages)");
    timeoutErr.name = "TimeoutError";

    let items: OfflineOutboxItem[] = [makeItem({ error: timeoutErr.message })];
    let attempts = 0;

    const flusher = createOnlineOutboxAutoFlusher<string>({
      isOnline: () => true,
      hasOfflineItems: (hostKey) => items.some((i) => i.hostKey === hostKey && i.status === "offline"),
      flush: async (hostKey) => {
        await drainOutboxQueue({
          hostKey,
          getItems: () => items,
          setItems: (next) => {
            items = next;
          },
          sendItem: async () => {
            attempts += 1;
            if (attempts === 1) throw timeoutErr;
          },
        });
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    expect([...ONLINE_OUTBOX_BACKOFF_MS]).toEqual([2_000, 5_000, 15_000]);

    flusher.schedule("https://host-a.test", "https://host-a.test");
    expect(clock.scheduledDelays).toEqual([2_000]);

    await clock.runNext();
    expect(attempts).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.error).toBe(timeoutErr.message);
    expect(clock.scheduledDelays).toEqual([2_000, 5_000]);

    await clock.runNext();
    expect(attempts).toBe(2);
    expect(items).toHaveLength(0);
    expect(clock.pendingCount()).toBe(0);
  });

  test("stops after bounded backoff attempts and skips scheduling when offline", async () => {
    const clock = createFakeClock();
    let online = false;
    let items: OfflineOutboxItem[] = [makeItem({ error: "Network timeout" })];
    let attempts = 0;

    const flusher = createOnlineOutboxAutoFlusher<string>({
      isOnline: () => online,
      hasOfflineItems: (hostKey) => items.some((i) => i.hostKey === hostKey && i.status === "offline"),
      flush: async () => {
        attempts += 1;
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    flusher.schedule("https://host-a.test", "https://host-a.test");
    expect(clock.scheduledDelays).toEqual([]);

    online = true;
    flusher.schedule("https://host-a.test", "https://host-a.test");
    while (await clock.runNext()) {}
    expect(clock.scheduledDelays).toEqual([2_000, 5_000, 15_000]);
    expect(attempts).toBe(3);
    expect(clock.pendingCount()).toBe(0);
  });
});
