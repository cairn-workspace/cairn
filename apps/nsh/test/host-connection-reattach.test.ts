import { expect, test } from "nsh/test";
import { cairnFetch, fetchBootstrapIfChanged } from "../src/api/http";
import type { HostConfig } from "../src/api/types";
import { reattachLocalHost } from "../src/store/app-store/host-connection";
import { hostConfig, selectedHost } from "../src/store/app-store/state";

function localHost(port: number): HostConfig {
  return {
    id: "this-computer",
    name: "This computer",
    url: `http://127.0.0.1:${port}`,
    token: "this-computer",
    source: "this-computer",
  };
}

test("cairnFetch auto-reattaches stale this-computer port and retries in-flight request", async () => {
  const originalFetch = globalThis.fetch;
  const stale = localHost(41001);
  const fresh = localHost(42002);
  hostConfig.set(stale);
  selectedHost.set(stale);

  const calledUrls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calledUrls.push(url);
    if (url.startsWith(stale.url)) {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }
    if (url === `${fresh.url}/api/accounts/login`) {
      return new Response(JSON.stringify({ ok: true, port: 42002 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    let reattachCalls = 0;
    const result = await cairnFetch<{ ok: boolean; port: number }>(
      stale,
      "/api/accounts/login",
      { method: "POST", body: { vendor: "codex" } },
      async (badHost) => {
        reattachCalls += 1;
        expect(badHost.url).toBe(stale.url);
        hostConfig.set(fresh);
        selectedHost.set(fresh);
        return fresh;
      },
    );
    expect(result).toEqual({ ok: true, port: 42002 });
    expect(reattachCalls).toBe(1);
    expect(hostConfig()?.url).toBe(fresh.url);
    expect(calledUrls).toEqual([
      `${stale.url}/api/accounts/login`,
      `${fresh.url}/api/accounts/login`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    hostConfig.set(null);
    selectedHost.set(null);
  }
});

test("reattachLocalHost deduplicates concurrent callers and updates hostConfig to refreshed port", async () => {
  const stale = localHost(41011);
  const fresh = localHost(42022);
  hostConfig.set(stale);
  selectedHost.set(stale);

  let startCalls = 0;
  const startStub = async () => {
    startCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return fresh;
  };

  try {
    const [a, b] = await Promise.all([
      reattachLocalHost(stale, { start: startStub }),
      reattachLocalHost(stale, { start: startStub }),
    ]);
    expect(startCalls).toBe(1);
    expect(a?.url).toBe(fresh.url);
    expect(b?.url).toBe(fresh.url);
    expect(hostConfig()?.url).toBe(fresh.url);
    expect(selectedHost()?.url).toBe(fresh.url);
  } finally {
    hostConfig.set(null);
    selectedHost.set(null);
  }
});

test("fetchBootstrapIfChanged does not reattach paired remote hosts on network failure", async () => {
  const originalFetch = globalThis.fetch;
  const remote: HostConfig = {
    id: "remote-1",
    name: "Remote",
    url: "https://remote.example.test",
    token: "tok",
    source: "paired",
  };
  globalThis.fetch = async () => {
    throw new TypeError("network down");
  };

  try {
    let caughtStatus: number | null = null;
    try {
      await fetchBootstrapIfChanged(remote, null);
    } catch (err) {
      caughtStatus = (err as { status?: number }).status ?? null;
    }
    expect(caughtStatus).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reattachLocalHost does not restart this-computer after sign-out clears hostConfig", async () => {
  const stale = localHost(41099);
  hostConfig.set(null);
  selectedHost.set(null);

  let startCalls = 0;
  const result = await reattachLocalHost(stale, {
    start: async () => {
      startCalls += 1;
      return localHost(42099);
    },
  });
  expect(result).toBe(null);
  expect(startCalls).toBe(0);
  expect(hostConfig()).toBe(null);
});

test("reattachLocalHost retries with bounded exponential backoff when local host fails transiently during restart", async () => {
  const stale = localHost(41101);
  const fresh = localHost(42102);
  hostConfig.set(stale);
  selectedHost.set(stale);

  let attempts = 0;
  const delays: number[] = [];
  try {
    const result = await reattachLocalHost(stale, {
      force: true,
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 500,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      start: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`host restarting (${attempts})`);
        return fresh;
      },
    } as never);
    expect(attempts).toBe(3);
    expect(delays).toEqual([100, 200]);
    expect(result?.url).toBe(fresh.url);
    expect(hostConfig()?.url).toBe(fresh.url);
    expect(selectedHost()?.url).toBe(fresh.url);
  } finally {
    hostConfig.set(null);
    selectedHost.set(null);
  }
});

test("reattachLocalHost surfaces concise error after exhausting bounded retries", async () => {
  const stale = localHost(41111);
  hostConfig.set(stale);
  selectedHost.set(stale);

  let attempts = 0;
  const delays: number[] = [];
  const exhaustedMessages: string[] = [];
  try {
    const result = await reattachLocalHost(stale, {
      force: true,
      maxAttempts: 3,
      baseDelayMs: 50,
      maxDelayMs: 150,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
      onExhausted: (msg: string) => {
        exhaustedMessages.push(msg);
      },
      start: async () => {
        attempts += 1;
        throw new Error("ECONNREFUSED local host down");
      },
    } as never);
    expect(result).toBe(null);
    expect(attempts).toBe(3);
    expect(delays).toEqual([50, 100]);
    expect(exhaustedMessages).toEqual(["ECONNREFUSED local host down"]);
  } finally {
    hostConfig.set(null);
    selectedHost.set(null);
  }
});
