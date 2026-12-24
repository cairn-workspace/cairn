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
