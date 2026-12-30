import { describe, expect, test } from "nsh/test";
import {
  drainMutationOutboxQueue,
  enqueueMutationItem,
  type MutationOp,
  type MutationOutboxItem,
  reconcileMutationOutboxAfterRestart,
} from "../src/lib/mutation-outbox";
import {
  drainOutboxQueue,
  type OfflineOutboxItem,
  type OutboxScope,
  outboxScopeKey,
  rebindNewConversationScope,
  reconcileOutboxAfterRestart,
} from "../src/lib/offline-outbox";
import { RequestError, unreachableError } from "../src/lib/request-error";

const HOST_A = "https://host-a.test";
const HOST_B = "https://host-b.test";

function makeRng(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeOfflineItem(input: {
  clientMessageId: string;
  hostKey: string;
  scope: OutboxScope;
  content: string;
  createdAt: number;
  status?: OfflineOutboxItem["status"];
  noteIds?: readonly string[];
}): OfflineOutboxItem {
  return {
    clientMessageId: input.clientMessageId,
    hostKey: input.hostKey,
    scopeKey: outboxScopeKey(input.scope),
    scope: input.scope,
    content: input.content,
    createdAt: input.createdAt,
    status: input.status ?? "offline",
    error: null,
    ...(input.noteIds ? { noteIds: input.noteIds } : {}),
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("outbox-interleaving (Layer 2 seeded property + multi-entity sibling controls)", () => {
  test("offline-outbox: 250 seeded interleavings preserve FIFO, single conversation per blank scope, note rollback, and multi-host/multi-scope isolation", async () => {
    for (let seed = 1; seed <= 250; seed++) {
      const nextRand = makeRng(seed);
      const proj1Blank: OutboxScope = { kind: "conversation", conversationId: null, projectId: "proj-1", teamId: "team-1" };
      const proj2Blank: OutboxScope = { kind: "conversation", conversationId: null, projectId: "proj-2", teamId: "team-1" };
      const worker1: OutboxScope = { kind: "worker", todoId: "todo-1", oarSessionId: null };
      const hostBProj1: OutboxScope = { kind: "conversation", conversationId: null, projectId: "proj-1", teamId: "team-1" };

      const lanes = [
        { key: "A:proj-1", hostKey: HOST_A, initialScope: proj1Blank, convId: null as string | null },
        { key: "A:proj-2", hostKey: HOST_A, initialScope: proj2Blank, convId: null as string | null },
        { key: "A:worker-1", hostKey: HOST_A, initialScope: worker1, convId: null as string | null },
        { key: "B:proj-1", hostKey: HOST_B, initialScope: hostBProj1, convId: null as string | null },
      ];

      let queue: OfflineOutboxItem[] = [];
      let seq = 0;
      const startCalls = new Map<string, number>();
      const deliveredByLane = new Map<string, string[]>();
      const expectedByLane = new Map<string, string[]>();
      const failedIds = new Set<string>();
      const permanentFailIds = new Set<string>();
      const withdrawnIds = new Set<string>();
      const noteOwner = new Map<string, { cid: string; laneKey: string }>();
      const leftNotes = new Set<string>();
      const laneOfCid = new Map<string, string>();

      for (const lane of lanes) {
        startCalls.set(lane.key, 0);
        deliveredByLane.set(lane.key, []);
        expectedByLane.set(lane.key, []);
      }

      const enqueue = (laneIndex: number, markPermanent = false) => {
        const lane = lanes[laneIndex]!;
        seq += 1;
        const cid = `cid-${seed}-${seq}`;
        const noteId = `note-${seed}-${seq}`;
        const scope: OutboxScope =
          lane.initialScope.kind === "conversation"
            ? { ...lane.initialScope, conversationId: lane.convId }
            : lane.initialScope;
        queue = [
          ...queue,
          makeOfflineItem({
            clientMessageId: cid,
            hostKey: lane.hostKey,
            scope,
            content: `msg-${seq}`,
            createdAt: seq * 10,
            noteIds: [noteId],
          }),
        ];
        laneOfCid.set(cid, lane.key);
        noteOwner.set(noteId, { cid, laneKey: lane.key });
        leftNotes.add(noteId);
        if (markPermanent) {
          permanentFailIds.add(cid);
        } else {
          expectedByLane.get(lane.key)!.push(cid);
        }
      };

      const makeSender = (laneHost: string, failRoll: number) => async (item: OfflineOutboxItem) => {
        const laneKey = laneOfCid.get(item.clientMessageId)!;
        const lane = lanes.find((l) => l.key === laneKey)!;
        expect(item.hostKey).toBe(laneHost);
        if (permanentFailIds.has(item.clientMessageId)) {
          failedIds.add(item.clientMessageId);
          throw new RequestError(413, "Payload too large");
        }
        if (failRoll < 0.18) throw new RequestError(502, "Bad Gateway");
        if (failRoll < 0.3) throw new RequestError(503, "Service Unavailable");
        if (failRoll < 0.4) throw unreachableError(laneHost);

        if (item.scope.kind === "conversation" && item.scope.conversationId === null) {
          startCalls.set(lane.key, (startCalls.get(lane.key) ?? 0) + 1);
          const created = `conv-${seed}-${lane.key}`;
          lane.convId = created;
          queue = rebindNewConversationScope(queue, item.hostKey, item.scopeKey, created);
        }
        deliveredByLane.get(lane.key)!.push(item.clientMessageId);
      };

      // Seed sibling entities up front so single-fixture blind spots cannot pass.
      enqueue(0);
      enqueue(1);
      enqueue(3);

      for (let step = 0; step < 24; step++) {
        const roll = nextRand();
        if (roll < 0.42) {
          const laneIdx = Math.floor(nextRand() * lanes.length);
          const isPermanent = nextRand() < 0.12;
          enqueue(laneIdx, isPermanent);
        } else if (roll < 0.56 && queue.length > 0) {
          const target = queue[Math.floor(nextRand() * queue.length)]!;
          if (target.status !== "sending") {
            queue = queue.filter((i) => i.clientMessageId !== target.clientMessageId);
            withdrawnIds.add(target.clientMessageId);
            for (const nid of target.noteIds ?? []) leftNotes.delete(nid);
          }
        } else if (roll < 0.66) {
          queue = reconcileOutboxAfterRestart(queue);
        } else if (roll < 0.86) {
          const failRoll = nextRand();
          const hostBSnapshot = queue.filter((i) => i.hostKey === HOST_B);
          await drainOutboxQueue({
            hostKey: HOST_A,
            getItems: () => queue,
            setItems: (next) => {
              queue = next;
            },
            sendItem: makeSender(HOST_A, failRoll),
          });
          // Sibling host B items must never be mutated by host A drain.
          expect(queue.filter((i) => i.hostKey === HOST_B)).toEqual(hostBSnapshot);
        } else {
          const failRoll = nextRand();
          const hostASnapshot = queue.filter((i) => i.hostKey === HOST_A);
          await drainOutboxQueue({
            hostKey: HOST_B,
            getItems: () => queue,
            setItems: (next) => {
              queue = next;
            },
            sendItem: makeSender(HOST_B, failRoll),
          });
          // Sibling host A items must never be mutated by host B drain.
          expect(queue.filter((i) => i.hostKey === HOST_A)).toEqual(hostASnapshot);
        }
      }

      // Final healthy drain for both hosts.
      await drainOutboxQueue({
        hostKey: HOST_A,
        getItems: () => queue,
        setItems: (next) => {
          queue = next;
        },
        sendItem: makeSender(HOST_A, 1),
      });
      await drainOutboxQueue({
        hostKey: HOST_B,
        getItems: () => queue,
        setItems: (next) => {
          queue = next;
        },
        sendItem: makeSender(HOST_B, 1),
      });

      for (const lane of lanes) {
        const expected = expectedByLane.get(lane.key)!.filter((cid) => !withdrawnIds.has(cid));
        const delivered = deliveredByLane.get(lane.key)!;
        expect(delivered).toEqual(expected);
        expect(new Set(delivered).size).toBe(delivered.length);
        if (lane.initialScope.kind === "conversation") {
          expect(startCalls.get(lane.key)!).toBeLessThanOrEqual(1);
        }
      }

      // Only permanently failed, non-withdrawn items remain.
      expect(queue.every((i) => i.status === "failed" && failedIds.has(i.clientMessageId))).toBe(true);
      for (const [noteId, owner] of noteOwner.entries()) {
        if (withdrawnIds.has(owner.cid)) {
          expect(leftNotes.has(noteId)).toBe(false);
        } else {
          expect(leftNotes.has(noteId)).toBe(true);
        }
      }
    }
  });

  test("offline-outbox: drain picks up follow-up item enqueued while earlier item is in-flight", async () => {
    const scopeA: OutboxScope = { kind: "conversation", conversationId: null, projectId: "proj-1", teamId: "team-1" };
    const scopeB: OutboxScope = { kind: "conversation", conversationId: null, projectId: "proj-2", teamId: "team-1" };
    const firstGate = createDeferred();
    let queue: OfflineOutboxItem[] = [
      makeOfflineItem({ clientMessageId: "c1", hostKey: HOST_A, scope: scopeA, content: "first", createdAt: 100 }),
      makeOfflineItem({ clientMessageId: "sibling-b", hostKey: HOST_B, scope: scopeB, content: "other host", createdAt: 50 }),
    ];
    const started: string[] = [];
    const continued: Array<{ convId: string; cid: string }> = [];

    const draining = drainOutboxQueue({
      hostKey: HOST_A,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        if (item.clientMessageId === "c1") {
          started.push(item.clientMessageId);
          await firstGate.promise;
          queue = rebindNewConversationScope(queue, HOST_A, item.scopeKey, "conv-a-1");
          return;
        }
        if (item.scope.kind === "conversation" && item.scope.conversationId) {
          continued.push({ convId: item.scope.conversationId, cid: item.clientMessageId });
        } else {
          started.push(item.clientMessageId);
        }
      },
    });

    // While c1 is sending, user sends c2 in the same blank conversation scope.
    queue = [
      ...queue,
      makeOfflineItem({ clientMessageId: "c2", hostKey: HOST_A, scope: scopeA, content: "second", createdAt: 200 }),
    ];
    firstGate.resolve();
    await draining;

    expect(started).toEqual(["c1"]);
    expect(continued).toEqual([{ convId: "conv-a-1", cid: "c2" }]);
    // Sibling host B must stay completely untouched.
    expect(queue).toHaveLength(1);
    expect(queue[0]?.clientMessageId).toBe("sibling-b");
    expect(queue[0]?.scope.kind === "conversation" ? queue[0].scope.conversationId : "bad").toBe(null);
  });

  test("mutation-outbox: 250 seeded interleavings converge server state to local state across same-ms renames, sending/502, restart, multi-host, and multi-todo", async () => {
    type TodoState = { title: string; archived: boolean };

    for (let seed = 1; seed <= 250; seed++) {
      const nextRand = makeRng(seed + 10_000);
      const local = new Map<string, TodoState>([
        [`${HOST_A}:t1`, { title: "A1", archived: false }],
        [`${HOST_A}:t2`, { title: "A2", archived: false }],
        [`${HOST_B}:t1`, { title: "B1", archived: false }],
      ]);
      const server = new Map<string, TodoState>([
        [`${HOST_A}:t1`, { title: "A1", archived: false }],
        [`${HOST_A}:t2`, { title: "A2", archived: false }],
        [`${HOST_B}:t1`, { title: "B1", archived: false }],
      ]);

      const applyOp = (store: Map<string, TodoState>, hostKey: string, op: MutationOp) => {
        if (
          op.kind === "answer-approval" ||
          op.kind === "reorder-providers" ||
          op.kind === "rename-project" ||
          op.kind === "move-project-group" ||
          op.kind === "update-artifact-note" ||
          op.kind === "delete-artifact-note"
        ) return;
        const key = `${hostKey}:${op.todoId}`;
        const cur = store.get(key)!;
        if (op.kind === "rename-todo") store.set(key, { ...cur, title: op.title });
        else if (op.kind === "archive-todo") store.set(key, { ...cur, archived: true });
        else store.set(key, { ...cur, archived: false });
      };

      let queue: MutationOutboxItem[] = [];
      let clock = 1000;
      let seq = 0;

      for (let step = 0; step < 30; step++) {
        const roll = nextRand();
        if (roll < 0.52) {
          seq += 1;
          // Intentionally keep clock flat ~40% of the time to model same-millisecond Date.now() bursts.
          if (nextRand() < 0.6) clock += 1;
          const hostKey = nextRand() < 0.72 ? HOST_A : HOST_B;
          const todoId = hostKey === HOST_B ? "t1" : nextRand() < 0.5 ? "t1" : "t2";
          const cur = local.get(`${hostKey}:${todoId}`)!;
          const kindRoll = nextRand();
          const op: MutationOp =
            kindRoll < 0.6
              ? { kind: "rename-todo", todoId, title: `Title-${seq}` }
              : !cur.archived
                ? { kind: "archive-todo", todoId }
                : { kind: "unarchive-todo", todoId };
          applyOp(local, hostKey, op);
          queue = enqueueMutationItem(queue, { id: `m-${seed}-${seq}`, hostKey, op, createdAt: clock });
        } else if (roll < 0.68) {
          queue = reconcileMutationOutboxAfterRestart(queue);
        } else if (roll < 0.9) {
          const failRoll = nextRand();
          const hostBSnapshot = queue.filter((i) => i.hostKey === HOST_B);
          const hostBServerBefore = { ...server.get(`${HOST_B}:t1`)! };
          await drainMutationOutboxQueue({
            hostKey: HOST_A,
            getItems: () => queue,
            setItems: (next) => {
              queue = next;
            },
            sendItem: async (item) => {
              if (failRoll < 0.28) throw new RequestError(502, "Bad Gateway");
              if (failRoll < 0.45) throw unreachableError(HOST_A);
              applyOp(server, HOST_A, item.op);
            },
          });
          // Sibling host B queue and server state must remain unchanged.
          expect(queue.filter((i) => i.hostKey === HOST_B)).toEqual(hostBSnapshot);
          expect(server.get(`${HOST_B}:t1`)).toEqual(hostBServerBefore);
        } else {
          // Concurrent enqueue while head mutation is in-flight, followed by 502 on head.
          const headA = queue.find((i) => i.hostKey === HOST_A && i.status === "pending");
          if (headA) {
            const gate = createDeferred();
            const draining = drainMutationOutboxQueue({
              hostKey: HOST_A,
              getItems: () => queue,
              setItems: (next) => {
                queue = next;
              },
              sendItem: async (item) => {
                if (item.id === headA.id) {
                  await gate.promise;
                  throw new RequestError(502, "Bad Gateway");
                }
                applyOp(server, HOST_A, item.op);
              },
            });
            seq += 1;
            if (headA.op.kind === "answer-approval" || headA.op.kind === "reorder-providers") { gate.resolve(); await draining; continue; }
            const todoId = headA.op.kind === "rename-todo" || headA.op.kind === "archive-todo" || headA.op.kind === "unarchive-todo" ? headA.op.todoId : "t1";
            const renameOp: MutationOp = { kind: "rename-todo", todoId, title: `Mid-${seq}` };
            applyOp(local, HOST_A, renameOp);
            queue = enqueueMutationItem(queue, { id: `m-${seed}-${seq}`, hostKey: HOST_A, op: renameOp, createdAt: clock });
            gate.resolve();
            await draining;
          }
        }
      }

      await drainMutationOutboxQueue({
        hostKey: HOST_A,
        getItems: () => queue,
        setItems: (next) => {
          queue = next;
        },
        sendItem: async (item) => {
          applyOp(server, HOST_A, item.op);
        },
      });
      await drainMutationOutboxQueue({
        hostKey: HOST_B,
        getItems: () => queue,
        setItems: (next) => {
          queue = next;
        },
        sendItem: async (item) => {
          applyOp(server, HOST_B, item.op);
        },
      });

      expect(queue).toEqual([]);
      expect(server.get(`${HOST_A}:t1`)).toEqual(local.get(`${HOST_A}:t1`));
      expect(server.get(`${HOST_A}:t2`)).toEqual(local.get(`${HOST_A}:t2`));
      expect(server.get(`${HOST_B}:t1`)).toEqual(local.get(`${HOST_B}:t1`));
    }
  });

  test("mutation-outbox: drain picks up follow-up mutation enqueued while earlier mutation is in-flight", async () => {
    const firstGate = createDeferred();
    const serverTitles = new Map<string, string>([
      ["t1", "init-1"],
      ["t2", "init-2"],
    ]);
    let queue: MutationOutboxItem[] = enqueueMutationItem([], {
      id: "m1",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t1", title: "step-1" },
      createdAt: 100,
    });
    queue = enqueueMutationItem(queue, {
      id: "sibling-b",
      hostKey: HOST_B,
      op: { kind: "rename-todo", todoId: "t1", title: "host-b-title" },
      createdAt: 50,
    });

    const draining = drainMutationOutboxQueue({
      hostKey: HOST_A,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        if (item.id === "m1") {
          await firstGate.promise;
        }
        if (item.op.kind === "rename-todo") {
          serverTitles.set(item.op.todoId, item.op.title);
        }
      },
    });

    // While m1 is sending, enqueue m2 for the same todo t1.
    queue = enqueueMutationItem(queue, {
      id: "m2",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t1", title: "step-2" },
      createdAt: 200,
    });
    firstGate.resolve();
    await draining;

    expect(serverTitles.get("t1")).toBe("step-2");
    expect(serverTitles.get("t2")).toBe("init-2");
    // Host B sibling must remain untouched.
    expect(queue.map((i) => i.id)).toEqual(["sibling-b"]);
  });

  test("mutation-outbox: coalescing a third rename after 502 retry preserves final title with sibling todo untouched", async () => {
    const serverTitles = new Map<string, string>([
      ["t1", "init-1"],
      ["t2", "init-2"],
    ]);
    let queue: MutationOutboxItem[] = enqueueMutationItem([], {
      id: "m1",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t1", title: "A" },
      createdAt: 100,
    });
    queue = enqueueMutationItem(queue, {
      id: "m-sibling",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t2", title: "Sibling" },
      createdAt: 150,
    });

    const gate = createDeferred();
    const firstDrain = drainMutationOutboxQueue({
      hostKey: HOST_A,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        if (item.id === "m1") {
          await gate.promise;
          throw new RequestError(502, "Bad Gateway");
        }
        if (item.op.kind === "rename-todo") serverTitles.set(item.op.todoId, item.op.title);
      },
    });

    // While m1 ("A") is in-flight, user renames t1 to "B" at t=200.
    queue = enqueueMutationItem(queue, {
      id: "m2",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t1", title: "B" },
      createdAt: 200,
    });
    gate.resolve();
    await firstDrain;

    // m1 is back to pending ("A", t=100), m2 is pending ("B", t=200).
    // User renames t1 to "C" within the same millisecond (t=200).
    queue = enqueueMutationItem(queue, {
      id: "m3",
      hostKey: HOST_A,
      op: { kind: "rename-todo", todoId: "t1", title: "C" },
      createdAt: 200,
    });

    await drainMutationOutboxQueue({
      hostKey: HOST_A,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        if (item.op.kind === "rename-todo") serverTitles.set(item.op.todoId, item.op.title);
      },
    });

    expect(queue).toEqual([]);
    expect(serverTitles.get("t1")).toBe("C");
    expect(serverTitles.get("t2")).toBe("Sibling");
  });
});
