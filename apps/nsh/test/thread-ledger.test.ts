import { expect, test } from "nsh/test";
import type { CairnMessage } from "../src/api/types";
import {
  appendOptimisticMessage,
  applyIncomingStreamMessage,
  isOptimisticMessage,
  messageSendKey,
  reconcileFetchedSnapshot,
  reconcileServerAck,
} from "../src/lib/thread-ledger";

function msg(id: string, role: string, text: string, clientMessageId?: string): CairnMessage {
  return {
    id,
    role,
    content: [{ type: "text", text }],
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
  };
}

test("messageSendKey derives stable key from clientMessageId or local- prefix", () => {
  expect(messageSendKey(msg("local-abc", "user", "hi"))).toBe("client:abc");
  expect(messageSendKey(msg("srv-1", "user", "hi", "abc"))).toBe("client:abc");
  expect(messageSendKey(msg("srv-1", "user", "hi"))).toBe(null);
  expect(isOptimisticMessage(msg("local-abc", "user", "hi"))).toBe(true);
  expect(isOptimisticMessage(msg("srv-1", "user", "hi"))).toBe(false);
});

test("short conversation snapshot rescues optimistic local-* message instead of clobbering", () => {
  const m1 = msg("srv-1", "user", "hello");
  const opt = msg("local-cid-2", "user", "second question", "cid-2");
  const merged = reconcileFetchedSnapshot([m1, opt], [m1], [], {
    pageSize: 50,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 500,
  });
  expect(merged.map((m) => m.id)).toEqual(["srv-1", "local-cid-2"]);
});

test("short conversation snapshot rescues live SSE message written during/after fetch start", () => {
  const m1 = msg("srv-1", "user", "hello");
  const live = msg("srv-2", "assistant", "streaming reply");
  const merged = reconcileFetchedSnapshot([m1, live], [m1], [], {
    pageSize: 50,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 1000,
  });
  expect(merged.map((m) => m.id)).toEqual(["srv-1", "srv-2"]);

  const staleDropped = reconcileFetchedSnapshot([m1, live], [m1], [], {
    pageSize: 50,
    fetchStartedAt: 2000,
    lastLiveWriteAt: 1000,
  });
  expect(staleDropped.map((m) => m.id)).toEqual(["srv-1"]);
});

test("SendKey dedupes SSE beating HTTP ack race cleanly with zero duplicates", () => {
  const opt = msg("local-cid-9", "user", "same text", "cid-9");
  const server = msg("srv-9", "user", "same text", "cid-9");
  const afterAppend = appendOptimisticMessage([], opt);
  expect(afterAppend.map((m) => m.id)).toEqual(["local-cid-9"]);

  const afterSse = applyIncomingStreamMessage(afterAppend, server);
  expect(afterSse.map((m) => m.id)).toEqual(["srv-9"]);

  const afterAck = reconcileServerAck(afterSse, "local-cid-9", server);
  expect(afterAck.map((m) => m.id)).toEqual(["srv-9"]);
});

test("reconcileServerAck replaces optimistic entry when HTTP ack beats SSE", () => {
  const opt = msg("local-cid-10", "user", "ping", "cid-10");
  const server = msg("srv-10", "user", "ping", "cid-10");
  const afterAck = reconcileServerAck([opt], "local-cid-10", server);
  expect(afterAck.map((m) => m.id)).toEqual(["srv-10"]);

  const afterLateSse = applyIncomingStreamMessage(afterAck, server);
  expect(afterLateSse.map((m) => m.id)).toEqual(["srv-10"]);
});

test("withdrawn tombstone prevents stale snapshot or late SSE from resurrecting message", () => {
  const m1 = msg("srv-1", "user", "keep");
  const withdrawn = msg("srv-2", "user", "withdrawn");
  const tombstones = new Set(["srv-2"]);

  const afterSse = applyIncomingStreamMessage([m1], withdrawn, tombstones);
  expect(afterSse.map((m) => m.id)).toEqual(["srv-1"]);

  const afterFetch = reconcileFetchedSnapshot([m1], [m1, withdrawn], [withdrawn], {
    pageSize: 50,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 1200,
    tombstones,
  });
  expect(afterFetch.map((m) => m.id)).toEqual(["srv-1"]);
});

test("long paginated conversation keeps loaded prefix before overlap and merges arrived events", () => {
  const older = msg("srv-0", "user", "old");
  const m1 = msg("srv-1", "user", "page-start");
  const m2 = msg("srv-2", "assistant", "mid");
  const m3 = msg("srv-3", "assistant", "live");
  const merged = reconcileFetchedSnapshot([older, m1, m2], [m1, m2], [m3], {
    pageSize: 2,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 1100,
  });
  expect(merged.map((m) => m.id)).toEqual(["srv-0", "srv-1", "srv-2", "srv-3"]);
});

test("short conversation dedupes persisted user message without clientMessageId against optimistic local-*", () => {
  const opt = msg("local-cid-11", "user", "same prompt");
  const savedWithoutCid = msg("srv-11", "user", "same prompt");
  const merged = reconcileFetchedSnapshot([opt], [savedWithoutCid], [], {
    pageSize: 50,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 1200,
  });
  expect(merged.map((m) => m.id)).toEqual(["srv-11"]);
});

test("long paginated conversation rescues unpersisted optimistic local-* message at the tail", () => {
  const m1 = msg("srv-1", "user", "page-start");
  const m2 = msg("srv-2", "assistant", "page-end");
  const opt = msg("local-cid-12", "user", "pending send", "cid-12");
  const merged = reconcileFetchedSnapshot([m1, m2, opt], [m1, m2], [], {
    pageSize: 2,
    fetchStartedAt: 1000,
    lastLiveWriteAt: 500,
  });
  expect(merged.map((m) => m.id)).toEqual(["srv-1", "srv-2", "local-cid-12"]);
});

test("legacy stream arrival without clientMessageId consumes only the first matching optimistic placeholder", () => {
  const opt1 = msg("local-c1", "user", "continue");
  const opt2 = msg("local-c2", "user", "continue");
  const incomingWithoutCid = msg("srv-1", "user", "continue");
  const after = applyIncomingStreamMessage([opt1, opt2], incomingWithoutCid);
  expect(after.map((m) => m.id)).toEqual(["local-c2", "srv-1"]);
});
