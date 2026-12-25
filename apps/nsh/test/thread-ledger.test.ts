import { expect, test } from "nsh/test";
import type { CairnMessage } from "../src/api/types";
import { sendKeyFromClientMessageId, ThreadLedger } from "../src/lib/thread-ledger";

function msg(overrides: Partial<CairnMessage> & { id: string }): CairnMessage {
  return {
    role: "user",
    content: "hello",
    createdAt: 1000,
    ...overrides,
  };
}

test("short conversation reload (latest.length < pageSize) rescues in-flight optimistic and live messages", () => {
  const ledger = new ThreadLedger();
  const base = [msg({ id: "m1", role: "user", content: "first" })];
  const withOpt = ledger.recordOptimistic(
    "cid-1",
    msg({ id: sendKeyFromClientMessageId("cid-1"), role: "user", content: "second" }),
    base,
  );
  const withLive = ledger.applyLiveMessage(
    msg({ id: "m-live", role: "assistant", content: "streaming reply" }),
    withOpt,
  );

  const staleServerSnapshot = [msg({ id: "m1", role: "user", content: "first" })];
  const reconciled = ledger.reconcileLoaded(withLive, staleServerSnapshot, [], 50);

  expect(reconciled.map((m) => m.id)).toEqual(["m1", "local-cid-1", "m-live"]);
});

test("SendKey dedupes WS-before-HTTP and HTTP-before-WS races without losing duplicate-text sends", () => {
  const ledger = new ThreadLedger();
  let shown: CairnMessage[] = [];

  shown = ledger.recordOptimistic("c1", msg({ id: "local-c1", content: "ok" }), shown);
  shown = ledger.recordOptimistic("c2", msg({ id: "local-c2", content: "ok" }), shown);

  shown = ledger.applyLiveMessage(msg({ id: "srv-1", clientMessageId: "c1", content: "ok" }), shown);
  expect(shown.map((m) => m.id)).toEqual(["srv-1", "local-c2"]);

  shown = ledger.confirmOptimistic("c1", msg({ id: "srv-1", clientMessageId: "c1", content: "ok" }), shown);
  expect(shown.map((m) => m.id)).toEqual(["srv-1", "local-c2"]);

  shown = ledger.confirmOptimistic("c2", msg({ id: "srv-2", clientMessageId: "c2", content: "ok" }), shown);
  expect(shown.map((m) => m.id)).toEqual(["srv-1", "srv-2"]);

  shown = ledger.applyLiveMessage(msg({ id: "srv-2", clientMessageId: "c2", content: "ok" }), shown);
  expect(shown.map((m) => m.id)).toEqual(["srv-1", "srv-2"]);
});

test("legacy WS arrival without clientMessageId dedupes only the earliest matching optimistic message", () => {
  const ledger = new ThreadLedger();
  let shown: CairnMessage[] = [];
  shown = ledger.recordOptimistic("c1", msg({ id: "local-c1", content: "continue" }), shown);
  shown = ledger.recordOptimistic("c2", msg({ id: "local-c2", content: "continue" }), shown);

  shown = ledger.applyLiveMessage(msg({ id: "srv-1", content: "continue" }), shown);
  expect(shown.map((m) => m.id)).toEqual(["srv-1", "local-c2"]);
});

test("tombstones prevent stale snapshots and live replays from resurrecting withdrawn messages", () => {
  const ledger = new ThreadLedger();
  const initial = [
    msg({ id: "m1", content: "keep" }),
    msg({ id: "m2", content: "withdraw me" }),
  ];

  const afterWithdraw = ledger.tombstone("m2", initial);
  expect(afterWithdraw.map((m) => m.id)).toEqual(["m1"]);

  const afterStaleFetch = ledger.reconcileLoaded(afterWithdraw, initial, [msg({ id: "m2", content: "withdraw me" })], 50);
  expect(afterStaleFetch.map((m) => m.id)).toEqual(["m1"]);

  const afterLiveReplay = ledger.applyLiveMessage(msg({ id: "m2", content: "withdraw me" }), afterStaleFetch);
  expect(afterLiveReplay.map((m) => m.id)).toEqual(["m1"]);

  ledger.untombstone("m2");
  const afterRollback = ledger.reconcileLoaded(afterLiveReplay, initial, [], 50);
  expect(afterRollback.map((m) => m.id)).toEqual(["m1", "m2"]);
});

test("reconcileLoaded preserves older scrolled-up history when latest fills a full page", () => {
  const ledger = new ThreadLedger();
  const shown = [
    msg({ id: "m1", content: "older-1" }),
    msg({ id: "m2", content: "older-2" }),
    msg({ id: "m3", content: "page-start" }),
    msg({ id: "local-c9", clientMessageId: "c9", content: "in-flight" }),
  ];
  ledger.recordOptimistic("c9", msg({ id: "local-c9", content: "in-flight" }), shown.slice(0, 3));

  const latest = [
    msg({ id: "m3", content: "page-start" }),
    msg({ id: "m4", content: "newer" }),
  ];
  const merged = ledger.reconcileLoaded(shown, latest, [], 2);
  expect(merged.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "local-c9"]);
  expect(sendKeyFromClientMessageId("c9")).toBe("local-c9");
});
