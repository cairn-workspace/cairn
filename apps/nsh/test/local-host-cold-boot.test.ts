import { LocalHost } from "cairn/native";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { cairnFetch } from "../src/api/http";
import type { CairnBootstrap, HostConfig } from "../src/api/types";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { writeCachedBootstrap } from "../src/lib/offline-cache";
import { dismissToast, toastMessage } from "../src/lib/toast";
import {
  bootstrapData,
  connectAndBootstrap,
  hostConfig,
  keepOpenTask,
  rightOpen,
  rightTabs,
} from "../src/store/app-store";
import { disposeAllTaskThreads, ensureTaskThreadLoaded, syncOpenTaskThreads, taskThreads } from "../src/store/app-store/task-threads";
import { activeTodos } from "../src/store/app-store/state";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSeededRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function makeBootstrap(): CairnBootstrap {
  return {
    teamId: "team-cold",
    user: { id: "u1", name: "Owner", locale: "zh-CN" },
    projects: [{ id: "p1", name: "Alpha", baseBranch: "main" }],
    chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator", activeRun: null, pending: [] }],
    machines: [{ id: "m1", name: "Mac", online: true }],
    todos: [
      { id: "todo-open", title: "Open task", projectId: "p1", oarSessionId: "sess-open", v: 1 },
      { id: "todo-closed", title: "Closed sibling", projectId: "p1", oarSessionId: "sess-closed", v: 1 },
    ],
  } as unknown as CairnBootstrap;
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test("cold boot on this-computer does not send empty-URL requests or toast before LocalHost is ready, then loads restored tab", async () => {
  const prevStorage = {
    getItem: Storage.getItem,
    setItem: Storage.setItem,
    removeItem: Storage.removeItem,
  };
  const prevFetch = globalThis.fetch;
  const prevLocalHostStart = LocalHost.start;
  const prevLocalHostAvailable = LocalHost.available;

  const mem = new Map<string, string>();
  const legacySaved = {
    id: "this-computer",
    name: "本机",
    url: "",
    token: "this-computer",
    source: "this-computer",
  };
  mem.set(STORAGE_KEYS.HOST, JSON.stringify(legacySaved));
  mem.set(STORAGE_KEYS.ONBOARDING_DONE, "1");
  mem.set(STORAGE_KEYS.OPEN_TASK, JSON.stringify({ cacheKey: "this-computer", todoId: "todo-open" }));

  Storage.getItem = async (key: string) => mem.get(key) ?? null;
  Storage.setItem = async (key: string, value: string) => {
    mem.set(key, value);
  };
  Storage.removeItem = async (key: string) => {
    mem.delete(key);
  };

  const boot = makeBootstrap();
  await writeCachedBootstrap("this-computer", boot);

  const askedUrls: string[] = [];
  const toastsSeen: string[] = [];
  const bridgeReady = makeDeferred<{ url: string; token: string }>();
  const localOrigin = "http://127.0.0.1:45678";

  LocalHost.available = () => true;
  LocalHost.start = () => bridgeReady.promise;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : String(input);
    askedUrls.push(url);
    if (url === "http://bridge.local/host/boot") {
      return new Response(JSON.stringify({ origin: localOrigin, serverRunning: true, lastBootError: null }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/bootstrap`)) {
      return new Response(JSON.stringify(boot), { status: 200, headers: { etag: 'W/"boot-1"' } });
    }
    if (url.startsWith(`${localOrigin}/api/oar/sessions?kind=helper`)) {
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/oar/sessions/sess-open/records`)) {
      return new Response(JSON.stringify({ records: [], latestGlobalSeq: 0, nativeAgents: [] }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/oar/sessions/sess-open`)) {
      return new Response(JSON.stringify({ id: "sess-open", status: "done" }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/todos/todo-open`)) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/conversations/`)) {
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/oar/sessions?kind=coordinator`)) {
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    }
    if (url.startsWith(`${localOrigin}/api/events/stream`)) {
      return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  dismissToast();
  hostConfig.set(null);
  bootstrapData.set(null);
  rightTabs.set([]);
  rightOpen.set(false);
  disposeAllTaskThreads();

  try {
    keepOpenTask();

    const connectPromise = connectAndBootstrap();
    await flushMicrotasks(25);
    const earlyToast = toastMessage();
    if (earlyToast) toastsSeen.push(earlyToast);

    // Pre-ready invariants: hostConfig must stay null, 0 HTTP calls, 0 error toasts,
    // and only the restored sibling tab (todo-open) is shown.
    expect(hostConfig()).toBeNull();
    expect(askedUrls).toEqual([]);
    expect(toastsSeen).toEqual([]);
    expect(rightOpen()).toBe(true);
    expect(rightTabs().map((t) => t.todoId)).toEqual(["todo-open"]);

    // Resolve LocalHost and complete cold boot.
    bridgeReady.resolve({ url: "http://bridge.local", token: "bridge-tok" });
    await connectPromise;
    await flushMicrotasks(30);
    const lateToast = toastMessage();
    if (lateToast) toastsSeen.push(lateToast);

    expect(hostConfig()?.url).toBe(localOrigin);
    expect(toastsSeen).toEqual([]);
    expect(askedUrls.some((u) => u.startsWith("/api/"))).toBe(false);
    expect(askedUrls.some((u) => u === `${localOrigin}/api/oar/sessions?kind=helper&limit=1000`)).toBe(true);
    expect(askedUrls.some((u) => u.startsWith(`${localOrigin}/api/oar/sessions/sess-open/records`))).toBe(true);
    expect(askedUrls.some((u) => u.includes("sess-closed"))).toBe(false);
    expect(taskThreads()["todo-open"]?.sessionId).toBe("sess-open");
    expect(taskThreads()["todo-closed"]).toBeUndefined();
    expect(activeTodos().length).toBe(2);
  } finally {
    dismissToast();
    disposeAllTaskThreads();
    rightTabs.set([]);
    rightOpen.set(false);
    bootstrapData.set(null);
    hostConfig.set(null);
    globalThis.fetch = prevFetch;
    LocalHost.start = prevLocalHostStart;
    LocalHost.available = prevLocalHostAvailable;
    Storage.getItem = prevStorage.getItem;
    Storage.setItem = prevStorage.setItem;
    Storage.removeItem = prevStorage.removeItem;
  }
});

test("cairnFetch rejects empty or non-HTTP host URLs without calling global fetch", async () => {
  const prevFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  try {
    const emptyHost: HostConfig = {
      id: "this-computer",
      name: "本机",
      url: "",
      token: "this-computer",
      source: "this-computer",
    };
    let rejected = false;
    try {
      await cairnFetch(emptyHost, "/api/oar/sessions?kind=helper&limit=1000");
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(called).toBe(false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("seeded randomized cold-boot interleavings never issue empty-URL fetches or error toasts", async () => {
  const prevFetch = globalThis.fetch;
  const origin = "http://127.0.0.1:45679";
  const boot = makeBootstrap();

  for (let seed = 1; seed <= 60; seed += 1) {
    const rng = makeSeededRng(seed);
    let emptyUrlFetches = 0;
    const loadedSessions = new Set<string>();
    const openIds = new Set<string>();
    let localReady = false;
    let liveBootDone = false;
    let cacheHydrated = false;
    let savedLoaded = false;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : String(input);
      if (!/^https?:\/\//i.test(url)) {
        emptyUrlFetches += 1;
        throw new Error(`relative url fetch: ${url}`);
      }
      if (url.includes("/records")) {
        const match = /\/sessions\/([^/]+)\/records/.exec(url);
        if (match?.[1]) loadedSessions.add(match[1]);
        return new Response(JSON.stringify({ records: [], latestGlobalSeq: 0, nativeAgents: [] }), { status: 200 });
      }
      if (url.includes("kind=helper")) {
        return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "sess", status: "done" }), { status: 200 });
    }) as typeof fetch;

    dismissToast();
    disposeAllTaskThreads();
    hostConfig.set(null);
    bootstrapData.set(null);
    rightTabs.set([]);
    rightOpen.set(false);

    try {
      const actions = [
        "loadSavedLocal",
        "hydrateCache",
        "restoreOpenTask",
        "userOpenSiblingTask",
        "localHostFailAndReconnect",
        "localHostReady",
        "liveBootstrap",
      ] as const;

      const remaining = new Set<string>(actions);
      while (remaining.size > 0) {
        const eligible = [...remaining].filter((a) => {
          if (a === "hydrateCache") return savedLoaded;
          if (a === "restoreOpenTask") return cacheHydrated;
          if (a === "userOpenSiblingTask") return cacheHydrated;
          if (a === "localHostFailAndReconnect") return savedLoaded && !localReady;
          if (a === "localHostReady") return savedLoaded;
          if (a === "liveBootstrap") return localReady;
          return true;
        });
        const pick = eligible[Math.floor(rng() * eligible.length)]!;
        remaining.delete(pick);

        if (pick === "loadSavedLocal") {
          savedLoaded = true;
        } else if (pick === "hydrateCache") {
          cacheHydrated = true;
          bootstrapData.set(boot);
          syncOpenTaskThreads([...openIds]);
        } else if (pick === "restoreOpenTask") {
          openIds.add("todo-open");
          await ensureTaskThreadLoaded("todo-open");
        } else if (pick === "userOpenSiblingTask") {
          openIds.add("todo-closed");
          await ensureTaskThreadLoaded("todo-closed");
        } else if (pick === "localHostFailAndReconnect") {
          // Pre-ready host must never be promoted into hostConfig.
          hostConfig.set(null);
          syncOpenTaskThreads([...openIds]);
        } else if (pick === "localHostReady") {
          localReady = true;
          remaining.delete("localHostFailAndReconnect");
          hostConfig.set({
            id: "this-computer",
            name: "本机",
            url: origin,
            token: "this-computer",
            source: "this-computer",
          });
        } else if (pick === "liveBootstrap") {
          liveBootDone = true;
          bootstrapData.set(boot);
          syncOpenTaskThreads([...openIds]);
        }

        await flushMicrotasks(8);
        expect(emptyUrlFetches).toBe(0);
        expect(toastMessage()).toBeNull();
        if (localReady && liveBootDone) {
          for (const id of openIds) {
            const expectedSession = id === "todo-open" ? "sess-open" : "sess-closed";
            expect(loadedSessions.has(expectedSession)).toBe(true);
          }
        }
      }
    } finally {
      dismissToast();
      disposeAllTaskThreads();
      hostConfig.set(null);
      bootstrapData.set(null);
      globalThis.fetch = prevFetch;
    }
  }
});
