import { expect, test } from "nsh/test";
import {
  bootstrapData,
  hostConfig,
  loadSettingsSection,
  removeApp,
  settingsCache,
} from "../src/store/app-store";
import type { CairnBootstrap } from "../src/api/types";

function setupHost() {
  hostConfig.set({
    id: "host-cache-test",
    name: "Test Host",
    url: "http://cache-test.local",
    token: "tok",
    source: "manual",
  });
  bootstrapData.set({
    teamId: "team-cache",
    projects: [],
    chiefThreads: [],
    todos: [],
    machines: [],
  });
  settingsCache.set({});
}

test("loadSettingsSection caches within 60s TTL, never flips loading with cached data, and respects force", async () => {
  setupHost();
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;

  let fetchCount = 0;
  const loadingSeen: boolean[] = [];
  let releaseNext: (() => void) | null = null;
  let delayNext = false;
  const release = () => {
    const fn = releaseNext;
    releaseNext = null;
    if (fn) fn();
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/data/composio/toolkits.json")) {
      return new Response(JSON.stringify({ toolkits: [] }), { status: 200 });
    }
    if (url.includes("/github/connection")) {
      return new Response(null, { status: 404 });
    }
    if (init?.method === "DELETE") {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    fetchCount += 1;
    if (delayNext) {
      await new Promise<void>((resolve) => {
        releaseNext = resolve;
      });
    }
    return new Response(JSON.stringify({ connectors: [{ id: `c-${fetchCount}` }] }), { status: 200 });
  }) as typeof fetch;

  try {
    await loadSettingsSection("apps");
    expect(fetchCount).toBe(1);
    expect(settingsCache().apps?.loading).toBe(false);
    expect(settingsCache().apps?.data).toEqual({ connectors: [{ id: "c-1" }] });

    now += 10_000;
    const skippedPromise = loadSettingsSection("apps");
    loadingSeen.push(Boolean(settingsCache().apps?.loading));
    await skippedPromise;
    expect(fetchCount).toBe(1);
    expect(loadingSeen).toEqual([false]);

    delayNext = true;
    const forcedPromise = loadSettingsSection("apps", { force: true });
    expect(settingsCache().apps?.loading).toBe(false);
    await Promise.resolve();
    expect(settingsCache().apps?.loading).toBe(false);
    release();
    delayNext = false;
    await forcedPromise;
    expect(fetchCount).toBe(2);
    expect(settingsCache().apps?.data).toEqual({ connectors: [{ id: "c-2" }] });

    now += 61_000;
    delayNext = true;
    const stalePromise = loadSettingsSection("apps");
    expect(settingsCache().apps?.loading).toBe(false);
    await Promise.resolve();
    expect(settingsCache().apps?.loading).toBe(false);
    release();
    delayNext = false;
    await stalePromise;
    expect(fetchCount).toBe(3);
    expect(settingsCache().apps?.data).toEqual({ connectors: [{ id: "c-3" }] });

    now += 5_000;
    await removeApp("c-3");
    expect(fetchCount).toBe(4);
    expect(settingsCache().apps?.loading).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    settingsCache.set({});
  }
});
