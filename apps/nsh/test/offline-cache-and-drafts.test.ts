import { describe, expect, test } from "nsh/test";
import type { CairnBootstrap, CairnMessage, CairnTodo } from "../src/api/types";
import {
  clearPersistedArtifactNoteDrafts,
  type PersistedArtifactNoteDraft,
  readPersistedArtifactNoteDrafts,
  writePersistedArtifactNoteDrafts,
} from "../src/lib/artifact-note-drafts";
import {
  clearHostCache,
  persistTodoDetail,
  preserveBootstrapHydratedDetails,
  readCachedBootstrap,
  readCachedMessages,
  readSavedActiveView,
  writeCachedBootstrap,
  writeCachedMessages,
  writeSavedActiveView,
} from "../src/lib/offline-cache";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  const writes: Array<{ key: string; bytes: number }> = [];
  const removes: string[] = [];
  return {
    writes,
    removes,
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      writes.push({ key, bytes: value.length });
      map.set(key, value);
    },
    async removeItem(key: string) {
      removes.push(key);
      map.delete(key);
    },
  };
}

const makeTodo = (id: string, extra: Partial<CairnTodo> = {}): CairnTodo => ({
  id,
  title: "Task " + id,
  projectId: "proj-1",
  ...extra,
});

const makeBootstrap = (todos: CairnTodo[]): CairnBootstrap =>
  ({
    teamId: "team-1",
    projects: [{ id: "proj-1", name: "Alpha", slug: "alpha", defaultConversationId: "conv-1" }],
    todos,
    machines: [],
    conversations: [],
    coordinatorConversationId: "conv-coord",
  }) as unknown as CairnBootstrap;

const makeMsg = (id: string, content: string): CairnMessage =>
  ({ id, role: "assistant", content, createdAt: 1700000000000 }) as unknown as CairnMessage;

const makeDraft = (id: string, n: number): PersistedArtifactNoteDraft => ({
  id,
  scopeKey: "todo-1",
  fileName: "index.html",
  versionLabel: "v1",
  n,
  anchor: { kind: "point", x: 0.5, y: 0.4 },
  body: "Fix #" + String(n),
  route: { kind: "composer" },
  createdAt: 1700000000000 + n,
  home: "worker:todo-1",
  error: "offline",
  cropDataUrl: "data:image/png;base64,iVBORw0KGgo=",
});

describe("offline-cache per-conversation LRU and host isolation", () => {
  test("writes one conversation without re-serializing other conversations", async () => {
    const s = makeMemoryStorage();
    await writeCachedMessages("conv-heavy", [makeMsg("m1", "x".repeat(4000))], "host-a", s);
    s.writes.length = 0;
    await writeCachedMessages("conv-small", [makeMsg("m2", "hi")], "host-a", s);
    expect(s.writes.reduce((n, w) => n + w.bytes, 0)).toBeLessThan(1000);
    expect(await readCachedMessages("conv-heavy", "host-a", s)).toHaveLength(1);
    expect(await readCachedMessages("conv-small", "host-a", s)).toHaveLength(1);
  });

  test("evicts oldest conversations past 60 and removes evicted keys", async () => {
    const s = makeMemoryStorage();
    for (let i = 0; i < 62; i += 1) {
      await writeCachedMessages("conv-" + String(i), [makeMsg("m-" + String(i), "msg " + String(i))], "host-a", s);
    }
    expect(await readCachedMessages("conv-0", "host-a", s)).toBeNull();
    expect(await readCachedMessages("conv-1", "host-a", s)).toBeNull();
    expect(await readCachedMessages("conv-2", "host-a", s)).toHaveLength(1);
    expect(s.removes.length).toBeGreaterThanOrEqual(2);
  });

  test("falls back to legacy CACHE_MESSAGES array when v2 key is absent", async () => {
    const s = makeMemoryStorage();
    await s.setItem(STORAGE_KEYS.CACHE_MESSAGES, JSON.stringify([{ conversationId: "old", messages: [makeMsg("m1", "hi")] }]));
    expect((await readCachedMessages("old", "this-computer", s))?.[0]?.id).toBe("m1");
  });

  test("isolates caches across hosts and clears only the target host on clearHostCache", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "A" })]), s);
    await writeCachedBootstrap("host-b", makeBootstrap([makeTodo("t2", { spec: "B" })]), s);
    await writeSavedActiveView("host-a", { kind: "worker", todoId: "t1", projectId: "proj-1" }, s);
    await writeSavedActiveView("host-b", { kind: "worker", todoId: "t2", projectId: "proj-1" }, s);
    await writeCachedMessages("c1", [makeMsg("ma", "A")], "host-a", s);
    await writeCachedMessages("c1", [makeMsg("mb", "B")], "host-b", s);
    await writePersistedArtifactNoteDrafts("host-a", [makeDraft("saving:1", 1)], s);
    await writePersistedArtifactNoteDrafts("host-b", [makeDraft("saving:2", 2)], s);

    await clearHostCache("host-a", s);

    expect(await readCachedBootstrap("host-a", undefined, s)).toBeNull();
    expect(await readSavedActiveView("host-a", s)).toBeNull();
    expect(await readCachedMessages("c1", "host-a", s)).toBeNull();
    expect(await readPersistedArtifactNoteDrafts("host-a", s)).toEqual([]);

    expect((await readCachedBootstrap("host-b", undefined, s))?.todos[0]?.spec).toBe("B");
    expect((await readCachedMessages("c1", "host-b", s))?.[0]?.id).toBe("mb");
    expect(await readPersistedArtifactNoteDrafts("host-b", s)).toHaveLength(1);
  });
});

describe("skeleton bootstrap hydration preservation", () => {
  test("preserves cached hydrated todo.spec when a skeleton bootstrap arrives later", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "Hydrated spec" })]), s);
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: null }), makeTodo("t2", { spec: null })]), s);
    const restored = await readCachedBootstrap("host-a", undefined, s);
    expect(restored?.todos.find((t) => t.id === "t1")?.spec).toBe("Hydrated spec");
    expect(restored?.todos.find((t) => t.id === "t2")?.spec).toBeNull();
  });

  test("preserves in-memory hydrated todo.spec when a skeleton refresh omits spec", () => {
    const current = makeBootstrap([makeTodo("t1", { spec: "Full spec", title: "Old" })]);
    const incoming = makeBootstrap([makeTodo("t1", { spec: null, title: "New" })]);
    const merged = preserveBootstrapHydratedDetails(current, incoming);
    expect(merged.todos[0]?.title).toBe("New");
    expect(merged.todos[0]?.spec).toBe("Full spec");
  });
});

describe("fetched task details across restarts", () => {
  test("a fetched detail fills the trimmed spec on the next start", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "", v: 4 })]), s);
    await persistTodoDetail("host-a", makeTodo("t1", { spec: "正文", v: 4 }), s);
    const restored = await readCachedBootstrap("host-a", undefined, s);
    expect(restored?.todos[0]?.spec).toBe("正文");
  });

  test("a cached detail of another version is left out", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "旧正文", v: 4 })]), s);
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "", v: 5 })]), s);
    const restored = await readCachedBootstrap("host-a", undefined, s);
    expect(restored?.todos[0]?.spec).toBe("");
  });

  test("a cached detail without a version is left out when the snapshot has one", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "旧正文" })]), s);
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "", v: 5 })]), s);
    const restored = await readCachedBootstrap("host-a", undefined, s);
    expect(restored?.todos[0]?.spec).toBe("");
  });

  test("in-memory hydration only carries over the same version", () => {
    const current = makeBootstrap([makeTodo("t1", { spec: "旧正文", v: 4 })]);
    const incoming = makeBootstrap([makeTodo("t1", { spec: "", v: 5 })]);
    expect(preserveBootstrapHydratedDetails(current, incoming).todos[0]?.spec).toBe("");
  });

  test("an empty fetched detail is not kept", async () => {
    const s = makeMemoryStorage();
    await writeCachedBootstrap("host-a", makeBootstrap([makeTodo("t1", { spec: "", v: 4 })]), s);
    await persistTodoDetail("host-a", makeTodo("t1", { spec: "", v: 4 }), s);
    const restored = await readCachedBootstrap("host-a", undefined, s);
    expect(restored?.todos[0]?.spec).toBe("");
  });
});

describe("persisted offline artifact note drafts", () => {
  test("persists and caps unsent drafts per host across restarts", async () => {
    const s = makeMemoryStorage();
    const drafts = Array.from({ length: 45 }, (_, i) => makeDraft("saving:" + String(i + 1), i + 1));
    await writePersistedArtifactNoteDrafts("host-a", drafts, s);
    const restored = await readPersistedArtifactNoteDrafts("host-a", s);
    expect(restored).toHaveLength(40);
    expect(restored[0]?.cropDataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(await readPersistedArtifactNoteDrafts("host-b", s)).toEqual([]);
    await clearPersistedArtifactNoteDrafts("host-a", s);
    expect(await readPersistedArtifactNoteDrafts("host-a", s)).toEqual([]);
  });
});
