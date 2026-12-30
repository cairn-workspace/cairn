import { describe, expect, test } from "nsh/test";
import {
  drainMutationOutboxQueue,
  enqueueMutationItem,
  type MutationOp,
  type MutationOutboxItem,
  type MutationStorageAdapter,
  mutationScopeKey,
  readMutationOutbox,
  reconcileMutationOutboxAfterRestart,
  writeMutationOutbox,
} from "../src/lib/mutation-outbox";
import { RequestError, unreachableError } from "../src/lib/request-error";

function createMemoryStorage(): MutationStorageAdapter {
  const map = new Map<string, string>();
  return {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
  };
}

describe("mutation-outbox", () => {
  test("coalesces pending renames and cancels opposing pending archive/unarchive ops", () => {
    const hostKey = "https://host-a.test";
    let items: MutationOutboxItem[] = [];
    items = enqueueMutationItem(items, {
      id: "m1",
      hostKey,
      op: { kind: "rename-todo", todoId: "t1", title: "First" },
      createdAt: 100,
    });
    items = enqueueMutationItem(items, {
      id: "m2",
      hostKey,
      op: { kind: "rename-todo", todoId: "t1", title: "Second" },
      createdAt: 200,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.op).toEqual({ kind: "rename-todo", todoId: "t1", title: "Second" });

    items = enqueueMutationItem(items, {
      id: "m3",
      hostKey,
      op: { kind: "archive-todo", todoId: "t1" },
      createdAt: 300,
    });
    expect(items).toHaveLength(2);

    items = enqueueMutationItem(items, {
      id: "m4",
      hostKey,
      op: { kind: "unarchive-todo", todoId: "t1" },
      createdAt: 400,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.op).toEqual({ kind: "rename-todo", todoId: "t1", title: "Second" });
  });

  test("persists across restarts and resets in-flight sending items to pending", async () => {
    const storage = createMemoryStorage();
    const saved: MutationOutboxItem[] = [
      {
        id: "m1",
        hostKey: "https://host-a.test",
        scopeKey: mutationScopeKey({ kind: "rename-todo", todoId: "t1", title: "Renamed" }),
        op: { kind: "rename-todo", todoId: "t1", title: "Renamed" },
        createdAt: 100,
        status: "sending",
        error: null,
      },
    ];
    await writeMutationOutbox(saved, storage);
    const loaded = reconcileMutationOutboxAfterRestart(await readMutationOutbox(storage));
    expect(loaded.map((i) => [i.id, i.status])).toEqual([["m1", "pending"]]);
  });

  test("drains FIFO, stops on retryable 502/offline errors, and invokes rollback on permanent 4xx", async () => {
    const hostKey = "https://host-a.test";
    let state: MutationOutboxItem[] = [];
    state = enqueueMutationItem(state, {
      id: "m1",
      hostKey,
      op: { kind: "rename-todo", todoId: "t1", title: "Bad" },
      createdAt: 100,
    });
    state = enqueueMutationItem(state, {
      id: "m2",
      hostKey,
      op: { kind: "archive-todo", todoId: "t2" },
      createdAt: 200,
    });
    state = enqueueMutationItem(state, {
      id: "m3",
      hostKey,
      op: { kind: "rename-todo", todoId: "t3", title: "Later" },
      createdAt: 300,
    });

    const rolledBack: string[] = [];
    const sent: string[] = [];
    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => state,
      setItems: (next) => {
        state = next;
      },
      sendItem: async (item) => {
        sent.push(item.id);
        if (item.id === "m1") throw new RequestError(403, "Forbidden");
        if (item.id === "m2") throw new RequestError(502, "Bad Gateway");
      },
      onPermanentFailure: (item) => {
        rolledBack.push(item.id);
      },
    });

    expect(sent).toEqual(["m1", "m2"]);
    expect(rolledBack).toEqual(["m1"]);
    expect(state.map((i) => [i.id, i.status])).toEqual([
      ["m2", "pending"],
      ["m3", "pending"],
    ]);
  });

  test("converges server state to local optimistic state across randomized offline/502/restart interleavings", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      let rng = seed * 2654435761;
      const nextRand = () => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        return rng / 0x100000000;
      };
      const hostKey = "https://host-a.test";
      const localState = new Map<string, { title: string; archived: boolean }>([
        ["t1", { title: "Init 1", archived: false }],
        ["t2", { title: "Init 2", archived: false }],
      ]);
      const serverState = new Map<string, { title: string; archived: boolean }>([
        ["t1", { title: "Init 1", archived: false }],
        ["t2", { title: "Init 2", archived: false }],
      ]);
      let queue: MutationOutboxItem[] = [];
      let seq = 0;

      const applyOp = (store: Map<string, { title: string; archived: boolean }>, op: MutationOp) => {
        if (
          op.kind === "answer-approval" ||
          op.kind === "reorder-providers" ||
          op.kind === "rename-project" ||
          op.kind === "move-project-group" ||
          op.kind === "update-artifact-note" ||
          op.kind === "delete-artifact-note"
        ) return;
        const cur = store.get(op.todoId)!;
        if (op.kind === "rename-todo") store.set(op.todoId, { ...cur, title: op.title });
        else if (op.kind === "archive-todo") store.set(op.todoId, { ...cur, archived: true });
        else store.set(op.todoId, { ...cur, archived: false });
      };

      for (let step = 0; step < 25; step++) {
        const roll = nextRand();
        if (roll < 0.55) {
          seq += 1;
          const todoId = nextRand() < 0.5 ? "t1" : "t2";
          const cur = localState.get(todoId)!;
          let op: MutationOp;
          const kindRoll = nextRand();
          if (kindRoll < 0.5) op = { kind: "rename-todo", todoId, title: `Title-${seq}` };
          else if (!cur.archived) op = { kind: "archive-todo", todoId };
          else op = { kind: "unarchive-todo", todoId };
          applyOp(localState, op);
          queue = enqueueMutationItem(queue, { id: `m-${seed}-${seq}`, hostKey, op, createdAt: seq * 10 });
        } else if (roll < 0.7) {
          queue = reconcileMutationOutboxAfterRestart(queue);
        } else {
          const failRoll = nextRand();
          await drainMutationOutboxQueue({
            hostKey,
            getItems: () => queue,
            setItems: (next) => {
              queue = next;
            },
            sendItem: async (item) => {
              if (failRoll < 0.25) throw new RequestError(502, "Bad Gateway");
              if (failRoll < 0.45) throw unreachableError(hostKey);
              applyOp(serverState, item.op);
            },
          });
        }
      }

      await drainMutationOutboxQueue({
        hostKey,
        getItems: () => queue,
        setItems: (next) => {
          queue = next;
        },
        sendItem: async (item) => {
          applyOp(serverState, item.op);
        },
      });

      expect(queue).toEqual([]);
      expect(serverState.get("t1")).toEqual(localState.get("t1"));
      expect(serverState.get("t2")).toEqual(localState.get("t2"));
    }
  });
  test("coalesces rapid reorder-providers and answer-approval mutations per scope and retries after 502", async () => {
    const hostKey = "http://h1";
    let queue: MutationOutboxItem[] = [];
    queue = enqueueMutationItem(queue, {
      id: "r1",
      hostKey,
      op: { kind: "reorder-providers", teamId: "team-1", order: ["a", "b", "c"] },
      createdAt: 10,
    });
    queue = enqueueMutationItem(queue, {
      id: "r2",
      hostKey,
      op: { kind: "reorder-providers", teamId: "team-1", order: ["c", "a", "b"] },
      createdAt: 20,
    });
    queue = enqueueMutationItem(queue, {
      id: "a1",
      hostKey,
      op: { kind: "answer-approval", sessionId: "s1", requestId: "req-1", optionId: "deny" },
      createdAt: 30,
    });
    queue = enqueueMutationItem(queue, {
      id: "a2",
      hostKey,
      op: { kind: "answer-approval", sessionId: "s1", requestId: "req-1", optionId: "allow" },
      createdAt: 40,
    });

    expect(queue.length).toBe(2);
    expect(queue[0]?.op).toEqual({ kind: "reorder-providers", teamId: "team-1", order: ["c", "a", "b"] });
    expect(queue[1]?.op).toEqual({ kind: "answer-approval", sessionId: "s1", requestId: "req-1", optionId: "allow" });

    let attempts = 0;
    const delivered: MutationOp[] = [];
    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        attempts += 1;
        if (attempts === 1) throw new RequestError(502, "Bad Gateway");
        delivered.push(item.op);
      },
    });
    expect(queue.length).toBe(2);

    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => queue,
      setItems: (next) => {
        queue = next;
      },
      sendItem: async (item) => {
        delivered.push(item.op);
      },
    });
    expect(queue).toEqual([]);
    expect(delivered).toEqual([
      { kind: "reorder-providers", teamId: "team-1", order: ["c", "a", "b"] },
      { kind: "answer-approval", sessionId: "s1", requestId: "req-1", optionId: "allow" },
    ]);
  });

  test("coalesces pending project rename and group move mutations per project scope without dropping distinct kinds", async () => {
    const hostKey = "https://host-a.test";
    let items: MutationOutboxItem[] = [];
    items = enqueueMutationItem(items, {
      id: "p1",
      hostKey,
      op: { kind: "rename-project", projectId: "proj-1", name: "Alpha" },
      createdAt: 100,
    });
    items = enqueueMutationItem(items, {
      id: "p2",
      hostKey,
      op: { kind: "move-project-group", projectId: "proj-1", group: "Work" },
      createdAt: 150,
    });
    items = enqueueMutationItem(items, {
      id: "p3",
      hostKey,
      op: { kind: "rename-project", projectId: "proj-1", name: "Alpha v2" },
      createdAt: 200,
    });
    items = enqueueMutationItem(items, {
      id: "p4",
      hostKey,
      op: { kind: "move-project-group", projectId: "proj-1", group: null },
      createdAt: 250,
    });

    expect(items).toHaveLength(2);
    expect(items.map((i) => i.scopeKey)).toEqual(["project:proj-1", "project:proj-1"]);
    expect(items.map((i) => i.op)).toEqual([
      { kind: "rename-project", projectId: "proj-1", name: "Alpha v2" },
      { kind: "move-project-group", projectId: "proj-1", group: null },
    ]);

    const sent: MutationOp[] = [];
    const failed: MutationOp[] = [];
    let attempt = 0;
    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => items,
      setItems: (next) => {
        items = next;
      },
      sendItem: async (item) => {
        attempt += 1;
        if (attempt === 1) throw unreachableError("offline");
        if (item.op.kind === "move-project-group") throw new RequestError(404, "missing");
        sent.push(item.op);
      },
      onPermanentFailure: (item) => {
        failed.push(item.op);
      },
    });
    expect(items).toHaveLength(2);
    expect(items[0]?.status).toBe("pending");

    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => items,
      setItems: (next) => {
        items = next;
      },
      sendItem: async (item) => {
        if (item.op.kind === "move-project-group") throw new RequestError(404, "missing");
        sent.push(item.op);
      },
      onPermanentFailure: (item) => {
        failed.push(item.op);
      },
    });
    expect(items).toHaveLength(0);
    expect(sent).toEqual([{ kind: "rename-project", projectId: "proj-1", name: "Alpha v2" }]);
    expect(failed).toEqual([{ kind: "move-project-group", projectId: "proj-1", group: null }]);
  });

  test("coalesces pending update-artifact-note ops, cancels pending updates on delete-artifact-note, and retries after 502", async () => {
    const hostKey = "https://host-a.test";
    let items: MutationOutboxItem[] = [];
    items = enqueueMutationItem(items, {
      id: "n1",
      hostKey,
      op: { kind: "update-artifact-note", teamId: "team-1", noteId: "note-1", body: "v1" },
      createdAt: 100,
    });
    items = enqueueMutationItem(items, {
      id: "n2",
      hostKey,
      op: { kind: "update-artifact-note", teamId: "team-1", noteId: "note-1", body: "v2" },
      createdAt: 150,
    });
    items = enqueueMutationItem(items, {
      id: "n3",
      hostKey,
      op: { kind: "update-artifact-note", teamId: "team-1", noteId: "note-2", body: "keep" },
      createdAt: 175,
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.scopeKey)).toEqual(["artifact-note:note-1", "artifact-note:note-2"]);
    expect(items[0]?.op).toEqual({ kind: "update-artifact-note", teamId: "team-1", noteId: "note-1", body: "v2" });

    items = enqueueMutationItem(items, {
      id: "n4",
      hostKey,
      op: { kind: "delete-artifact-note", teamId: "team-1", noteId: "note-1" },
      createdAt: 200,
    });
    items = enqueueMutationItem(items, {
      id: "n5",
      hostKey,
      op: { kind: "delete-artifact-note", teamId: "team-1", noteId: "note-1" },
      createdAt: 220,
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.op)).toEqual([
      { kind: "update-artifact-note", teamId: "team-1", noteId: "note-2", body: "keep" },
      { kind: "delete-artifact-note", teamId: "team-1", noteId: "note-1" },
    ]);

    const sent: MutationOp[] = [];
    let attempt = 0;
    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => items,
      setItems: (next) => {
        items = next;
      },
      sendItem: async (item) => {
        attempt += 1;
        if (attempt === 1) throw new RequestError(502, "Bad Gateway");
        sent.push(item.op);
      },
    });
    expect(items).toHaveLength(2);

    await drainMutationOutboxQueue({
      hostKey,
      getItems: () => items,
      setItems: (next) => {
        items = next;
      },
      sendItem: async (item) => {
        sent.push(item.op);
      },
    });
    expect(items).toHaveLength(0);
    expect(sent).toEqual([
      { kind: "update-artifact-note", teamId: "team-1", noteId: "note-2", body: "keep" },
      { kind: "delete-artifact-note", teamId: "team-1", noteId: "note-1" },
    ]);
  });
});
