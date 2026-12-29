import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import {
  createOarWsMultiplexer,
  registerHostOarMultiplexer,
  resetHostOarMultiplexers,
  subscribeHostOarRecordStream,
  unregisterHostOarMultiplexer,
} from "../../src/lib/oar-ws-multiplexer";

const rec = (sessionId: string, globalSeq: number, text = `m-${globalSeq}`): OarStreamRecord => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq,
  kind: "assistant",
  payload: { text },
});

const makeTransport = (initialConnected = true) => {
  let connected = initialConnected;
  const sent: Record<string, unknown>[] = [];
  return {
    transport: {
      isConnected: () => connected,
      send: (frame: string) => {
        if (!connected) return false;
        sent.push(JSON.parse(frame) as Record<string, unknown>);
        return true;
      },
    },
    sent,
    setConnected: (next: boolean) => {
      connected = next;
    },
  };
};

test("multiplexes 8 concurrent sessions over 1 transport and isolates delivery", () => {
  const { transport, sent } = makeTransport(true);
  const mux = createOarWsMultiplexer(transport);
  const received = new Map<string, number[]>();
  const handles = Array.from({ length: 8 }, (_, i) => {
    const sid = `sess-${i + 1}`;
    received.set(sid, []);
    return mux.subscribe(sid, 0, {
      onRecords: (recs) => received.get(sid)!.push(...recs.map((r) => r.globalSeq)),
      onReconnecting: () => {},
      onExpired: () => {},
    });
  });

  expect(mux.activeSessionCount()).toBe(8);
  expect(sent.filter((f) => f.type === "oar.subscribe").length).toBe(8);

  mux.handleOarRecords("sess-3", [rec("sess-3", 1), rec("sess-3", 2)]);
  mux.handleOarRecords("sess-8", [rec("sess-8", 5)]);
  expect(received.get("sess-3")).toEqual([1, 2]);
  expect(received.get("sess-8")).toEqual([5]);
  expect(received.get("sess-1")).toEqual([]);

  for (const h of handles) h.close();
  expect(mux.activeSessionCount()).toBe(0);
  expect(sent.filter((f) => f.type === "oar.unsubscribe").length).toBe(8);
});

test("refcounted OwnedSubscription shares 1 server subscription until last view closes", () => {
  const { transport, sent } = makeTransport(true);
  const mux = createOarWsMultiplexer(transport);
  const a: number[] = [];
  const b: number[] = [];
  const subA = mux.subscribe("sess-shared", 2, {
    onRecords: (recs) => a.push(...recs.map((r) => r.globalSeq)),
    onReconnecting: () => {},
    onExpired: () => {},
  });
  const subB = mux.subscribe("sess-shared", 4, {
    onRecords: (recs) => b.push(...recs.map((r) => r.globalSeq)),
    onReconnecting: () => {},
    onExpired: () => {},
  });

  expect(sent.filter((f) => f.type === "oar.subscribe").length).toBe(1);
  mux.handleOarRecords("sess-shared", [rec("sess-shared", 3), rec("sess-shared", 5)]);
  expect(a).toEqual([3, 5]);
  expect(b).toEqual([5]);

  subA.close();
  expect(sent.filter((f) => f.type === "oar.unsubscribe").length).toBe(0);
  mux.handleOarRecords("sess-shared", [rec("sess-shared", 6)]);
  expect(a).toEqual([3, 5]);
  expect(b).toEqual([5, 6]);

  subB.close();
  expect(sent.filter((f) => f.type === "oar.unsubscribe").length).toBe(1);
});

test("reconnect re-subscribes from latest cursor, deduplicates out-of-order frames, and handles oar.expired", () => {
  const { transport, sent, setConnected } = makeTransport(true);
  const mux = createOarWsMultiplexer(transport);
  const got: number[] = [];
  let expired = 0;
  mux.subscribe("sess-r", 1, {
    onRecords: (recs) => got.push(...recs.map((r) => r.globalSeq)),
    onReconnecting: () => {},
    onExpired: () => {
      expired += 1;
    },
  });

  mux.handleOarRecords("sess-r", [rec("sess-r", 3), rec("sess-r", 2), rec("sess-r", 2), rec("sess-r", 1)]);
  expect(got).toEqual([2, 3]);

  setConnected(false);
  mux.handleDisconnected();
  setConnected(true);
  mux.handleConnected();
  const resubs = sent.filter((f) => f.type === "oar.subscribe" && f.sessionId === "sess-r");
  expect(resubs.at(-1)?.afterSeq).toBe(3);

  mux.handleOarExpired("sess-r");
  expect(expired).toBe(1);
  expect(mux.activeSessionCount()).toBe(0);
});

test("rapid subscribe/unsubscribe race delivers no stale records and pending host switch tears down cleanly", () => {
  resetHostOarMultiplexers();
  const stale: number[] = [];
  const pendingCancelled = subscribeHostOarRecordStream("https://h1.test/", "sess-early", 0, {
    onRecords: (recs) => stale.push(...recs.map((r) => r.globalSeq)),
    onReconnecting: () => {},
    onExpired: () => {},
  });
  pendingCancelled.close();

  const live: number[] = [];
  subscribeHostOarRecordStream("https://h1.test", "sess-live", 0, {
    onRecords: (recs) => live.push(...recs.map((r) => r.globalSeq)),
    onReconnecting: () => {},
    onExpired: () => {},
  });

  const t1 = makeTransport(true);
  const mux1 = createOarWsMultiplexer(t1.transport);
  registerHostOarMultiplexer("https://h1.test", mux1);
  expect(t1.sent.map((f) => f.sessionId)).toEqual(["sess-live"]);

  mux1.handleOarRecords("sess-early", [rec("sess-early", 1)]);
  mux1.handleOarRecords("sess-live", [rec("sess-live", 1)]);
  expect(stale).toEqual([]);
  expect(live).toEqual([1]);

  unregisterHostOarMultiplexer("https://h1.test", mux1);
  mux1.handleOarRecords("sess-live", [rec("sess-live", 2)]);
  expect(live).toEqual([1]);
  resetHostOarMultiplexers();
});
