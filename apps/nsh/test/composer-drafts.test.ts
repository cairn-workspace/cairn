import { expect, test } from "nsh/test";
import {
  ComposerDraftManager,
  type ComposerDraftSnapshot,
  type ComposerDraftStorage,
  type ComposerDraftTransport,
  draftScopeForView,
} from "../src/lib/composer-drafts";

function createMemoryStorage(initial: Record<string, string> = {}): ComposerDraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
    removeItem: async (key) => {
      map.delete(key);
    },
  };
}

function createMemoryTransport(initial: Record<string, ComposerDraftSnapshot> = {}) {
  const server = new Map<string, ComposerDraftSnapshot>(Object.entries(initial));
  const saves: Array<{ scope: string; content: string }> = [];
  const loads: string[] = [];
  let failSaves = false;
  let tick = 1000;

  const transport: ComposerDraftTransport = {
    load: async (scope) => {
      loads.push(scope);
      return server.get(scope) ?? { content: "", updatedAt: null };
    },
    save: async (scope, content) => {
      saves.push({ scope, content });
      if (failSaves) throw new Error("save failed");
      if (content === "") {
        server.delete(scope);
        return { content: "", updatedAt: null };
      }
      tick += 1;
      const snap: ComposerDraftSnapshot = { content, updatedAt: tick };
      server.set(scope, snap);
      return snap;
    },
  };

  return {
    transport,
    server,
    saves,
    loads,
    setFailSaves: (fail: boolean) => {
      failSaves = fail;
    },
  };
}

test("draftScopeForView maps coordinator, project, and worker views to server scopes", () => {
  expect(draftScopeForView({ kind: "coordinator" })).toBe("chief");
  expect(draftScopeForView({ kind: "project", projectId: "p1" })).toBe("chief:p1");
  expect(draftScopeForView({ kind: "worker", todoId: "t42", projectId: "p1" })).toBe("todo:t42");
});

test("isolates drafts per conversation when switching chats and flushes on switch", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport();
  let active = "";
  const manager = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: (_scope, content) => {
      active = content;
    },
    debounceMs: 5000,
  });

  await manager.activate("chief");
  expect(active).toBe("");

  manager.edit("chief", "coordinator note");
  active = "coordinator note";

  await manager.activate("chief:p1");
  expect(active).toBe("");
  expect(remote.server.get("chief")?.content).toBe("coordinator note");

  manager.edit("chief:p1", "project note");
  active = "project note";

  await manager.activate("todo:t1");
  expect(active).toBe("");
  expect(remote.server.get("chief:p1")?.content).toBe("project note");

  await manager.activate("chief");
  expect(active).toBe("coordinator note");

  await manager.activate("chief:p1");
  expect(active).toBe("project note");

  manager.dispose();
});

test("restores persisted drafts after remount or restart from local storage and server", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport({
    "chief:p2": { content: "from another device", updatedAt: 2000 },
  });

  const first = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 10,
  });
  await first.activate("chief");
  first.edit("chief", "survives restart");
  await first.flush("chief");
  first.dispose();

  const seen: Record<string, string> = {};
  const second = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: (scope, content) => {
      seen[scope] = content;
    },
    debounceMs: 10,
  });

  await second.activate("chief");
  expect(seen.chief).toBe("survives restart");

  await second.activate("chief:p2");
  expect(seen["chief:p2"]).toBe("from another device");

  second.dispose();
});

test("clears local and remote draft on send and stays empty after restart", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport();
  const first = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 10,
  });

  await first.activate("chief");
  first.edit("chief", "ready to send");
  await first.flush("chief");
  expect(remote.server.get("chief")?.content).toBe("ready to send");

  await first.clear("chief");
  expect(remote.server.has("chief")).toBe(false);
  expect(storage.map.size).toBe(0);
  first.dispose();

  let restored = "untouched";
  const second = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: (_scope, content) => {
      restored = content;
    },
    debounceMs: 10,
  });
  await second.activate("chief");
  expect(restored).toBe("");
  second.dispose();
});

test("preserves local draft when server save fails and retries on restart without clobbering", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport({
    chief: { content: "stale server copy", updatedAt: 500 },
  });
  remote.setFailSaves(true);

  const first = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 10,
  });
  await first.activate("chief");
  first.edit("chief", "unsynced local edit");
  await first.flush("chief");
  expect(remote.server.get("chief")?.content).toBe("stale server copy");
  first.dispose();

  remote.setFailSaves(false);
  let restored = "";
  const second = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: (_scope, content) => {
      restored = content;
    },
    debounceMs: 10,
  });
  await second.activate("chief");
  expect(restored).toBe("unsynced local edit");
  expect(remote.server.get("chief")?.content).toBe("unsynced local edit");
  second.dispose();
});

test("does not resurrect a sent draft when clear save fails before restart", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport({
    chief: { content: "already sent", updatedAt: 900 },
  });
  const first = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 10,
  });
  await first.activate("chief");
  remote.setFailSaves(true);
  await first.clear("chief");
  expect(remote.server.get("chief")?.content).toBe("already sent");
  first.dispose();

  remote.setFailSaves(false);
  let restored = "should-clear";
  const second = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: (_scope, content) => {
      restored = content;
    },
    debounceMs: 10,
  });
  await second.activate("chief");
  expect(restored).toBe("");
  expect(remote.server.has("chief")).toBe(false);
  second.dispose();
});

test("ignores stale remote load after switching chats", async () => {
  const storage = createMemoryStorage();
  const gate: { resolve?: (snap: ComposerDraftSnapshot) => void } = {};
  const transport: ComposerDraftTransport = {
    load: (scope) => {
      if (scope === "chief") {
        return new Promise((resolve) => {
          gate.resolve = resolve;
        });
      }
      return Promise.resolve({ content: "project draft", updatedAt: 100 });
    },
    save: async (_scope, content) => ({ content, updatedAt: 101 }),
  };

  let active = "";
  const manager = new ComposerDraftManager({
    storage,
    transport: () => transport,
    onDraft: (_scope, content) => {
      active = content;
    },
  });

  const slowActivate = manager.activate("chief");
  await manager.activate("chief:p1");
  expect(active).toBe("project draft");

  gate.resolve?.({ content: "late chief draft", updatedAt: 50 });
  await slowActivate;
  expect(active).toBe("project draft");

  manager.dispose();
});

test("beginSend/clear/endSend never bounce stale drafts back across interleaved PUT, GET, and activate while keeping sibling scope intact", async () => {
  const storage = createMemoryStorage();
  const server = new Map<string, ComposerDraftSnapshot>([
    ["chief:p2", { content: "sibling-draft", updatedAt: 10 }],
  ]);
  let tick = 10;
  const pendingGets: Array<{ scope: string; resolve: () => void }> = [];
  const pendingPuts: Array<{ scope: string; content: string; resolve: () => void; reject: () => void }> = [];
  let inFlightSend = false;
  const bouncedDuringSend: string[] = [];

  const transport: ComposerDraftTransport = {
    load: (scope) =>
      new Promise((resolve) => {
        pendingGets.push({
          scope,
          resolve: () => resolve(server.get(scope) ?? { content: "", updatedAt: null }),
        });
      }),
    save: (scope, content) =>
      new Promise((resolve, reject) => {
        pendingPuts.push({
          scope,
          content,
          resolve: () => {
            if (content === "") {
              server.delete(scope);
              resolve({ content: "", updatedAt: null });
              return;
            }
            tick += 1;
            const snap = { content, updatedAt: tick };
            server.set(scope, snap);
            resolve(snap);
          },
          reject: () => reject(new Error("transient put failure")),
        });
      }),
  };

  const manager = new ComposerDraftManager({
    storage,
    transport: () => transport,
    onDraft: (scope, content) => {
      if (scope === "chief:p1" && inFlightSend && content !== "") {
        bouncedDuringSend.push(content);
      }
    },
    debounceMs: 5000,
  });

  // Deterministic LCG PRNG for reproducible interleaving verification.
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  const drainPromise = async (promise: Promise<void>) => {
    let done = false;
    void promise.finally(() => {
      done = true;
    });
    for (let ticks = 0; ticks < 50 && !done; ticks += 1) {
      while (pendingPuts.length > 0) pendingPuts.shift()!.resolve();
      while (pendingGets.length > 0) pendingGets.shift()!.resolve();
      await Promise.resolve();
    }
    expect(done).toBe(true);
    await promise;
  };

  await drainPromise(manager.activate("chief:p1"));

  // Seeded interleaving across edit -> flush -> beginSend -> activate -> stale GET/PUT settle -> clear.
  for (let round = 0; round < 32; round += 1) {
    const words = `msg-${round}`;
    manager.edit("chief:p1", words);
    if (nextRand() % 2 === 0) void manager.flush("chief:p1");
    if (nextRand() % 2 === 0) void manager.activate("chief:p1");

    inFlightSend = true;
    manager.beginSend("chief:p1");
    const putCountBefore = pendingPuts.length;
    void manager.activate("chief:p1");
    void manager.flush("chief:p1");
    // No new PUT may start while sending.
    expect(pendingPuts.length).toBe(putCountBefore);

    // Shuffle settlement of in-flight GETs and PUTs while sending.
    while (pendingGets.length > 0 || pendingPuts.length > 0) {
      const pickGet = pendingGets.length > 0 && (pendingPuts.length === 0 || nextRand() % 2 === 0);
      if (pickGet) {
        pendingGets.shift()!.resolve();
      } else {
        const put = pendingPuts.shift()!;
        if (nextRand() % 5 === 0) put.reject();
        else put.resolve();
      }
      await Promise.resolve();
    }

    expect(bouncedDuringSend).toEqual([]);
    await drainPromise(manager.clear("chief:p1"));
    inFlightSend = false;

    expect(server.has("chief:p1")).toBe(false);
    expect(server.get("chief:p2")?.content).toBe("sibling-draft");
  }

  // Also test an in-flight PUT W failing AFTER clear() starts: clear() must still send PUT "".
  manager.edit("chief:p1", "fail-while-clearing");
  const flushFlight = manager.flush("chief:p1");
  expect(pendingPuts).toHaveLength(1);
  const firstPut = pendingPuts.shift()!;
  const clearAfterFail = manager.clear("chief:p1");
  firstPut.reject();
  await drainPromise(Promise.all([flushFlight, clearAfterFail]).then(() => undefined));
  expect(server.has("chief:p1")).toBe(false);
  expect(server.get("chief:p2")?.content).toBe("sibling-draft");

  manager.dispose();
});
