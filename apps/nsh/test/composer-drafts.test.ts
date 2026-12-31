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

test("beginSend cancels debounce timer, syncs sibling views, blocks stale activate/load, and commits cleanly", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport({
    "chief:p1": { content: "stale server draft", updatedAt: 10 },
    chief: { content: "sibling draft", updatedAt: 11 },
  });
  let mainText = "";
  let portalText = "";
  const mainId = Symbol("main");
  const portalId = Symbol("portal");
  const manager = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 25,
  });
  manager.subscribe(mainId, () => "chief:p1", (_scope, content) => {
    mainText = content;
  });
  manager.subscribe(portalId, () => "chief:p1", (_scope, content) => {
    portalText = content;
  });

  await manager.activate("chief:p1");
  expect(mainText).toBe("stale server draft");
  expect(portalText).toBe("stale server draft");

  manager.edit("chief:p1", "new message", mainId);
  mainText = "new message";
  expect(portalText).toBe("new message");

  // Begin send immediately before debounce timer fires.
  const token = manager.beginSend("chief:p1", "new message", mainId);
  mainText = "";
  expect(portalText).toBe("");

  // Even if activate runs while send is in flight, old draft must never refill either view.
  await manager.activate("chief:p1");
  expect(mainText).toBe("");
  expect(portalText).toBe("");

  // Wait past debounce window: server must NOT receive "new message".
  await new Promise((r) => setTimeout(r, 60));
  expect(remote.saves.every((s) => s.content === "")).toBe(true);

  await manager.commitSend("chief:p1", token);
  expect(remote.server.has("chief:p1")).toBe(false);
  expect(remote.server.get("chief")?.content).toBe("sibling draft");
  expect(mainText).toBe("");
  expect(portalText).toBe("");

  manager.dispose();
});

test("typing during in-flight send preserves new text on commit, and abortSend restores only if untouched", async () => {
  const storage = createMemoryStorage();
  const remote = createMemoryTransport({
    chief: { content: "sibling untouched", updatedAt: 5 },
  });
  let mainText = "";
  let portalText = "";
  const mainId = Symbol("main");
  const portalId = Symbol("portal");
  const manager = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 5000,
  });
  manager.subscribe(mainId, () => "chief:p1", (_s, c) => {
    mainText = c;
  });
  manager.subscribe(portalId, () => "chief:p1", (_s, c) => {
    portalText = c;
  });

  manager.edit("chief:p1", "first", mainId);
  mainText = "first";
  const token1 = manager.beginSend("chief:p1", "first", mainId);
  mainText = "";
  // Empty echo during send is ignored.
  manager.edit("chief:p1", "", portalId);
  // Typing identical or new text during send breaks sending state and preserves draft.
  manager.edit("chief:p1", "second", mainId);
  mainText = "second";
  expect(portalText).toBe("second");

  await manager.commitSend("chief:p1", token1);
  expect(mainText).toBe("second");
  expect(portalText).toBe("second");
  expect(remote.server.get("chief")?.content).toBe("sibling untouched");

  // Abort when untouched restores both main and portal views.
  const token2 = manager.beginSend("chief:p1", "second", mainId);
  mainText = "";
  expect(portalText).toBe("");
  manager.abortSend("chief:p1", token2, "second", mainId);
  mainText = "second";
  expect(portalText).toBe("second");

  // Abort after user typed new text leaves new text intact.
  const token3 = manager.beginSend("chief:p1", "second", mainId);
  mainText = "";
  manager.edit("chief:p1", "third", mainId);
  mainText = "third";
  manager.abortSend("chief:p1", token3, "second", mainId);
  expect(mainText).toBe("third");
  expect(portalText).toBe("third");

  manager.dispose();
});

test("seeded randomized interleaving preserves send, in-flight edit, and sibling scope invariants (240 steps)", async () => {
  const scopes = ["chief", "chief:p1"] as const;
  type Scope = (typeof scopes)[number];

  let seed = 0x51a7c0de;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const storage = createMemoryStorage();
  const remote = createMemoryTransport();
  const editors: Record<Scope, { main: string; portal: string }> = {
    chief: { main: "", portal: "" },
    "chief:p1": { main: "", portal: "" },
  };
  const mainId = Symbol("main");
  const portalId = Symbol("portal");
  const inFlight: Record<Scope, { token: symbol; words: string; typedNew: string | null } | null> = {
    chief: null,
    "chief:p1": null,
  };
  const committedEmpty: Record<Scope, boolean> = { chief: false, "chief:p1": false };

  const manager = new ComposerDraftManager({
    storage,
    transport: () => remote.transport,
    onDraft: () => {},
    debounceMs: 5000,
  });
  for (const s of scopes) {
    manager.subscribe(Symbol(`main-${s}`), () => s, (_sc, content) => {
      editors[s].main = content;
    });
    manager.subscribe(Symbol(`portal-${s}`), () => s, (_sc, content) => {
      editors[s].portal = content;
    });
  }
  void mainId;
  void portalId;

  let seq = 0;
  for (let step = 0; step < 240; step += 1) {
    const s = scopes[Math.floor(rand() * scopes.length)]!;
    const other: Scope = s === "chief" ? "chief:p1" : "chief";
    const otherBefore = { ...editors[other] };
    const otherServerBefore = remote.server.get(other)?.content;
    const op = Math.floor(rand() * 7);

    if (op === 0) {
      // User edit
      seq += 1;
      const text = `msg-${s}-${seq}`;
      editors[s].main = text;
      editors[s].portal = text;
      manager.edit(s, text);
      if (inFlight[s]) inFlight[s]!.typedNew = text;
      committedEmpty[s] = false;
    } else if (op === 1) {
      // Toggle save failure
      remote.setFailSaves(rand() < 0.3);
      await manager.flush(s);
    } else if (op === 2) {
      // Activate / stale remote load
      await manager.activate(s);
    } else if (op === 3 && !inFlight[s]) {
      // Begin send
      const words = editors[s].main || `send-${s}-${++seq}`;
      editors[s].main = "";
      const token = manager.beginSend(s, words);
      inFlight[s] = { token, words, typedNew: null };
      committedEmpty[s] = false;
    } else if (op === 4 && inFlight[s]) {
      // Commit send
      const cur = inFlight[s]!;
      inFlight[s] = null;
      remote.setFailSaves(false);
      await manager.commitSend(s, cur.token);
      if (cur.typedNew === null) committedEmpty[s] = true;
    } else if (op === 5 && inFlight[s]) {
      // Abort send
      const cur = inFlight[s]!;
      inFlight[s] = null;
      manager.abortSend(s, cur.token, cur.words);
      if (cur.typedNew === null) {
        editors[s].main = cur.words;
        editors[s].portal = cur.words;
      }
    } else if (op === 6 && inFlight[s] && inFlight[s]!.typedNew === null) {
      // Type during in-flight send
      seq += 1;
      const next = `typed-during-${seq}`;
      editors[s].main = next;
      manager.edit(s, next);
      inFlight[s]!.typedNew = next;
    }

    // Invariant 1: sibling scope editors stay untouched; server copy only changes when activate() flushes the sibling's own dirty draft.
    expect(editors[other]).toEqual(otherBefore);
    if (op !== 2) {
      expect(remote.server.get(other)?.content).toBe(otherServerBefore);
    } else if (remote.server.get(other)?.content !== otherServerBefore) {
      expect(remote.server.get(other)?.content).toBe(otherBefore.main);
    }

    // Invariant 2: committed empty scope stays empty on both views and server
    if (committedEmpty[s] && !inFlight[s]) {
      expect(editors[s].main).toBe("");
      expect(editors[s].portal).toBe("");
      expect(remote.server.has(s)).toBe(false);
    }

    // Invariant 3: active in-flight send without new typing stays empty on both views
    if (inFlight[s] && inFlight[s]!.typedNew === null) {
      expect(editors[s].main).toBe("");
      expect(editors[s].portal).toBe("");
    }

    // Invariant 4: text typed during in-flight send is preserved on both views
    if (inFlight[s]?.typedNew) {
      expect(editors[s].main).toBe(inFlight[s]!.typedNew);
      expect(editors[s].portal).toBe(inFlight[s]!.typedNew);
    }
  }

  manager.dispose();
});

test("clear() waits for and drains past a failed in-flight PUT, and activate() during send stays empty", async () => {
  const storage = createMemoryStorage();
  const server = new Map<string, ComposerDraftSnapshot>([
    ["chief:p2", { content: "sibling-draft", updatedAt: 10 }],
  ]);
  const pendingPuts: Array<{ scope: string; content: string; resolve: () => void; reject: () => void }> = [];
  const emitted: Array<{ scope: string; content: string }> = [];
  let tick = 10;

  const transport: ComposerDraftTransport = {
    load: async (scope) => server.get(scope) ?? { content: "", updatedAt: null },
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
    onDraft: (scope, content) => emitted.push({ scope, content }),
    debounceMs: 5000,
  });

  await manager.activate("chief:p1");

  // 1. In-flight non-empty PUT fails AFTER clear() starts: clear() must still send PUT "".
  manager.edit("chief:p1", "fail-while-clearing");
  const flushFlight = manager.flush("chief:p1");
  expect(pendingPuts).toHaveLength(1);
  const clearFlight = manager.clear("chief:p1");
  pendingPuts.shift()!.reject();
  for (let i = 0; i < 6 && pendingPuts.length === 0; i += 1) {
    await Promise.resolve();
  }
  expect(pendingPuts).toHaveLength(1);
  expect(pendingPuts[0]?.content).toBe("");
  pendingPuts.shift()!.resolve();
  await flushFlight;
  await clearFlight;
  expect(server.has("chief:p1")).toBe(false);
  expect(server.get("chief:p2")?.content).toBe("sibling-draft");

  // 2. Switching away to chief:p2 and back to chief:p1 during in-flight send notifies "".
  manager.edit("chief:p1", "slow-send-draft");
  const slowFlush = manager.flush("chief:p1");
  expect(pendingPuts).toHaveLength(1);
  const token = manager.beginSend("chief:p1", "slow-send-draft");
  pendingPuts.shift()!.resolve();
  await slowFlush;

  await manager.activate("chief:p2");
  emitted.length = 0;
  await manager.activate("chief:p1");
  expect(emitted.at(-1)).toEqual({ scope: "chief:p1", content: "" });

  const commitFlight = manager.commitSend("chief:p1", token);
  for (let i = 0; i < 6 && !pendingPuts.some((p) => p.scope === "chief:p1" && p.content === ""); i += 1) {
    await Promise.resolve();
  }
  const clearPut = pendingPuts.find((p) => p.scope === "chief:p1" && p.content === "");
  expect(clearPut).toBeDefined();
  clearPut!.resolve();
  await commitFlight;
  expect(server.has("chief:p1")).toBe(false);
  expect(server.get("chief:p2")?.content).toBe("sibling-draft");

  manager.dispose();
});
