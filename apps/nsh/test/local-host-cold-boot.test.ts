import { expect, test } from "nsh/test";
import { cairnFetch } from "../src/api/http";
import { savedThisComputer } from "../src/api/this-computer";
import { isReadyHostConfig, type HostConfig, type SavedHostEntry } from "../src/api/types";

function makeRng(seed: number): () => number {
  let state = (seed * 2654435761) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test("savedThisComputer stays unready with null url until LocalHost.start yields an origin", () => {
  expect(savedThisComputer.source).toBe("this-computer");
  expect(savedThisComputer.url).toBe(null);
  expect(isReadyHostConfig(savedThisComputer)).toBe(false);
  expect(
    isReadyHostConfig({
      id: "local",
      name: "This computer",
      url: "",
      token: "",
      source: "this-computer",
    }),
  ).toBe(false);
  expect(
    isReadyHostConfig({
      id: "local",
      name: "This computer",
      url: "   ",
      token: "",
      source: "this-computer",
    }),
  ).toBe(false);
  expect(
    isReadyHostConfig({
      id: "local",
      name: "This computer",
      url: "/api/bootstrap",
      token: "",
      source: "this-computer",
    }),
  ).toBe(false);
  expect(
    isReadyHostConfig({
      id: "local",
      name: "This computer",
      url: "http://127.0.0.1:43123",
      token: "tok",
      source: "this-computer",
    }),
  ).toBe(true);
});

test("cairnFetch rejects unready empty-URL hosts before invoking global fetch", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const unreadyHost = { ...savedThisComputer, url: "" } as unknown as HostConfig;
    let caught: Error | null = null;
    try {
      await cairnFetch(unreadyHost, "/api/bootstrap");
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).not.toBe(null);
    expect(fetchCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("seeded cold-boot interleaving preserves LocalHostColdBoot invariants across 300 steps", async () => {
  const originalFetch = globalThis.fetch;
  const fetchUrls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    fetchUrls.push(String(input));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  try {
    const rng = makeRng(7332);
    let bootState: "idle" | "starting" | "ready" | "failed" = "idle";
    let bootOrigin: string | null = null;
    let selectedHost: SavedHostEntry | null = null;
    let readyHost: HostConfig | null = null;
    let portSeq = 41000;

    for (let step = 0; step < 300; step += 1) {
      const roll = Math.floor(rng() * 6);
      if (roll === 0) {
        selectedHost = savedThisComputer;
        readyHost = null;
        if (bootState !== "starting") {
          bootState = "starting";
          bootOrigin = null;
        }
      } else if (roll === 1 && bootState === "starting") {
        portSeq += 1;
        bootOrigin = `http://127.0.0.1:${portSeq}`;
        bootState = "ready";
        if (selectedHost?.source === "this-computer") {
          const candidate: HostConfig = { ...savedThisComputer, url: bootOrigin, token: "t" };
          if (isReadyHostConfig(candidate)) {
            readyHost = candidate;
          }
        }
      } else if (roll === 2 && bootState === "starting") {
        bootState = "failed";
        bootOrigin = null;
        readyHost = null;
      } else if (roll === 3) {
        selectedHost = {
          id: "remote-1",
          name: "Remote",
          url: "https://remote.example.test",
          token: "tok",
          source: "paired",
        };
        readyHost = isReadyHostConfig(selectedHost) ? selectedHost : null;
      } else if (roll === 4) {
        selectedHost = null;
        readyHost = null;
        bootState = "idle";
        bootOrigin = null;
      } else {
        const prevCalls = fetchUrls.length;
        if (readyHost) {
          await cairnFetch(readyHost, "/api/bootstrap");
          expect(fetchUrls.length).toBe(prevCalls + 1);
          expect(fetchUrls[fetchUrls.length - 1]?.startsWith("http")).toBe(true);
        } else {
          const invalid = (selectedHost ?? savedThisComputer) as unknown as HostConfig;
          if (!isReadyHostConfig(invalid)) {
            let threw = false;
            try {
              await cairnFetch(invalid, "/api/bootstrap");
            } catch {
              threw = true;
            }
            expect(threw).toBe(true);
            expect(fetchUrls.length).toBe(prevCalls);
          }
        }
      }

      if (readyHost) {
        expect(isReadyHostConfig(readyHost)).toBe(true);
        if (readyHost.source === "this-computer") {
          expect(bootState).toBe("ready");
          expect(readyHost.url).toBe(bootOrigin);
        }
      }
      if (selectedHost === null) {
        expect(readyHost).toBe(null);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
