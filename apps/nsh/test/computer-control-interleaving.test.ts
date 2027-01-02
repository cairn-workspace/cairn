import { describe, expect, test } from "nsh/test";
import {
  browserTabTitle,
  createComputerControlCoordinator,
  isBlankBrowserUrl,
  isLeaseRequiredError,
  normalizeBrowserTabs,
  normalizeBrowserUrl,
} from "../src/lib/computer-control";
import { eligibleBrowserMachines } from "../src/lib/local-capabilities";
import { browserForMachine } from "../src/lib/machine-surfaces";
import { RequestError } from "../src/lib/request-error";
import { computeComputerStage, SEAT } from "../src/lib/takeover-motion";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("computer-control helpers", () => {
  test("isLeaseRequiredError detects 409 lease errors and ignores unrelated failures", () => {
    expect(isLeaseRequiredError(new Error("a live control lease is required"))).toBe(true);
    expect(isLeaseRequiredError(new Error("control lease expired or lost"))).toBe(true);
    expect(isLeaseRequiredError(new RequestError(409, "lease invalid"))).toBe(true);
    expect(isLeaseRequiredError(new RequestError(409, "machine offline"))).toBe(false);
    expect(isLeaseRequiredError(new Error("network timeout"))).toBe(false);
  });

  test("normalizeBrowserUrl matches Chrome omnibox URL vs Google search classification", () => {
    // Explicit valid URLs and domains
    expect(normalizeBrowserUrl("  example.com  ")).toBe("https://example.com/");
    expect(normalizeBrowserUrl("12306.cn")).toBe("https://12306.cn/");
    expect(normalizeBrowserUrl("中文.cn")).toBe("https://xn--fiq228c.cn/");
    expect(normalizeBrowserUrl("http://mac-mini.tail-demo.example.com/path")).toBe(
      "http://mac-mini.tail-demo.example.com/path",
    );
    expect(normalizeBrowserUrl("https://github.com/cairn-workspace/cairn")).toBe(
      "https://github.com/cairn-workspace/cairn",
    );

    // Real IPs, localhost, and explicit host:port
    expect(normalizeBrowserUrl("localhost:3000/app")).toBe("http://localhost:3000/app");
    expect(normalizeBrowserUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
    expect(normalizeBrowserUrl("1.2.3.4")).toBe("http://1.2.3.4/");
    expect(normalizeBrowserUrl("10.0.0.8:8000/v1")).toBe("http://10.0.0.8:8000/v1");
    expect(normalizeBrowserUrl("[::1]:3000/app")).toBe("http://[::1]:3000/app");
    expect(normalizeBrowserUrl("devbox:5173/dashboard")).toBe("http://devbox:5173/dashboard");

    // Non-URL inputs search Google instead of resolving as 0.0.0.x or failing DNS
    expect(normalizeBrowserUrl("123")).toBe("https://www.google.com/search?q=123");
    expect(normalizeBrowserUrl("  123  ")).toBe("https://www.google.com/search?q=123");
    expect(normalizeBrowserUrl("0")).toBe("https://www.google.com/search?q=0");
    expect(normalizeBrowserUrl("3.14")).toBe("https://www.google.com/search?q=3.14");
    expect(normalizeBrowserUrl("1.2")).toBe("https://www.google.com/search?q=1.2");
    expect(normalizeBrowserUrl("1.2.3")).toBe("https://www.google.com/search?q=1.2.3");
    expect(normalizeBrowserUrl("999.999.999.999")).toBe("https://www.google.com/search?q=999.999.999.999");
    expect(normalizeBrowserUrl("0177.0.0.1")).toBe("https://www.google.com/search?q=0177.0.0.1");
    expect(normalizeBrowserUrl("0x7f000001")).toBe("https://www.google.com/search?q=0x7f000001");
    expect(normalizeBrowserUrl("hello")).toBe("https://www.google.com/search?q=hello");
    expect(normalizeBrowserUrl("not a url")).toBe("https://www.google.com/search?q=not+a+url");
    expect(normalizeBrowserUrl("中文")).toBe("https://www.google.com/search?q=%E4%B8%AD%E6%96%87");
    expect(normalizeBrowserUrl("今天 天气")).toBe(
      "https://www.google.com/search?q=%E4%BB%8A%E5%A4%A9+%E5%A4%A9%E6%B0%94",
    );
    expect(normalizeBrowserUrl("site:github.com")).toBe("https://www.google.com/search?q=site%3Agithub.com");
    expect(normalizeBrowserUrl("site:github.com cairn")).toBe(
      "https://www.google.com/search?q=site%3Agithub.com+cairn",
    );
    expect(normalizeBrowserUrl("user@example.com")).toBe("https://www.google.com/search?q=user%40example.com");
    expect(normalizeBrowserUrl("v1.2")).toBe("https://www.google.com/search?q=v1.2");
    expect(normalizeBrowserUrl("123:456")).toBe("https://www.google.com/search?q=123%3A456");

    // Empty and disallowed schemes remain rejected
    expect(normalizeBrowserUrl("")).toBeNull();
    expect(normalizeBrowserUrl("   ")).toBeNull();
    expect(normalizeBrowserUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeBrowserUrl("ftp://example.com/file")).toBeNull();
    expect(normalizeBrowserUrl("data:text/html,hi")).toBeNull();
    expect(normalizeBrowserUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeBrowserUrl("http://")).toBeNull();
  });

  test("isBlankBrowserUrl identifies empty and new-tab pages only", () => {
    expect(isBlankBrowserUrl("")).toBe(true);
    expect(isBlankBrowserUrl(null)).toBe(true);
    expect(isBlankBrowserUrl("about:blank")).toBe(true);
    expect(isBlankBrowserUrl("chrome://newtab")).toBe(true);
    expect(isBlankBrowserUrl("chrome://new-tab-page/")).toBe(true);
    expect(isBlankBrowserUrl("https://example.com")).toBe(false);
  });

  test("normalizeBrowserTabs normalizes agent-browser tab entries, titles, and single active tab", () => {
    expect(browserTabTitle({ title: "", url: "https://mac-mini.tail-demo.example.com/status" }, "新标签页")).toBe(
      "mac-mini.tail-demo.example.com",
    );
    expect(browserTabTitle({ title: "", url: "about:blank" }, "新标签页")).toBe("新标签页");
    expect(
      normalizeBrowserTabs(
        [
          { tabId: "t1", url: "https://example.com", title: "Example", active: true },
          { tabId: "t2", url: "https://www.iana.org/domains/reserved", title: "", active: true },
          { tabId: "t1", url: "https://dup.example.com", title: "Duplicate" },
        ],
        "新标签页",
      ),
    ).toEqual([
      { id: "t1", url: "https://example.com", title: "Example", active: true },
      { id: "t2", url: "https://www.iana.org/domains/reserved", title: "www.iana.org", active: false },
    ]);
    const fallbackActive = normalizeBrowserTabs(
      [
        { id: "a", url: "about:blank" },
        { targetId: "b", url: "https://example.org", label: "docs" },
      ],
      "新标签页",
    );
    expect(fallbackActive).toEqual([
      { id: "a", url: "about:blank", title: "新标签页", active: true },
      { id: "b", url: "https://example.org", title: "docs", active: false },
    ]);
  });

  test("eligibleBrowserMachines and browserForMachine route cross-machine browsers cleanly", () => {
    const machines = eligibleBrowserMachines([
      { id: "m-off", name: "Offline", online: false, capabilities: { osPlatform: "linux" } },
      { id: "m-ios", name: "iPhone 16", online: true, capabilities: { osPlatform: "ios" } },
      { id: "m-mac", name: "Mac", online: true, capabilities: { osPlatform: "darwin" } },
      { id: "m-linux", name: "Ubuntu Build", online: true, capabilities: { osPlatform: "linux" } },
    ]);
    expect(machines.map((m) => m.id)).toEqual(["m-mac", "m-linux"]);

    const records = [
      { id: "b-mac", kind: "browser" as const, scopeKey: "browser:machine-m-mac", state: "running" as const, machine: { id: "m-mac", name: "Mac", online: true }, activity: null },
      { id: "b-linux", kind: "browser" as const, scopeKey: "browser:machine-m-linux", state: "running" as const, machine: { id: "m-linux", name: "Ubuntu Build", online: true }, activity: null },
      { id: "b-linux-w", kind: "browser" as const, scopeKey: "browser:worker-sess-1", state: "running" as const, machine: { id: "m-linux", name: "Ubuntu Build", online: true }, activity: null },
    ];
    expect(browserForMachine(records, "m-mac")?.id).toBe("b-mac");
    expect(browserForMachine(records, "m-linux")?.id).toBe("b-linux-w");
    expect(browserForMachine(records, "m-linux", "sess-1")?.id).toBe("b-linux-w");
    expect(browserForMachine(records, "m-win")).toBeNull();
  });

  test("computeComputerStage bottomReserve lifts screen and seat above expanded portal dock", () => {
    const base = computeComputerStage(1240, 740, 1.6);
    const expanded = computeComputerStage(1240, 740, 1.6, { bottomReserve: 52 });
    expect(expanded.seat.y + SEAT.height).toBeLessThan(base.seat.y + SEAT.height);
    expect(expanded.seat.y + SEAT.height).toBeLessThanOrEqual(740 - 52);
  });
});

describe("computer-control deterministic interleaving across two sibling computers", () => {
  test("ignores background reconnect during foreground transitions and keeps sibling computers isolated", () => {
    const coord = createComputerControlCoordinator();
    const userGenA = coord.begin("comp-a", "user");

    // Sibling comp-b is unaffected by comp-a's foreground transition.
    expect(coord.shouldIgnore("comp-b", "reconnect")).toBe(false);
    expect(coord.shouldIgnore("comp-a", "reconnect")).toBe(true);
    expect(coord.isTransitioning("comp-a")).toBe(true);
    expect(coord.isTransitioning("comp-b")).toBe(false);

    // Completing comp-a hand-back must not mark comp-a as disconnected.
    expect(coord.wasDisconnected("comp-a", userGenA)).toBe(false);
    coord.end("comp-a", "user");
    expect(coord.shouldIgnore("comp-a", "reconnect")).toBe(false);
    expect(coord.isTransitioning("comp-a")).toBe(false);

    // A disconnect on comp-a invalidates comp-a's older generation, never comp-b's.
    const genB = coord.begin("comp-b", "mount");
    const genA2 = coord.begin("comp-a", "user");
    coord.markDisconnected("comp-a");
    expect(coord.isCurrent("comp-a", genA2)).toBe(false);
    expect(coord.wasDisconnected("comp-a", genA2)).toBe(true);
    expect(coord.isCurrent("comp-b", genB)).toBe(true);
    expect(coord.wasDisconnected("comp-b", genB)).toBe(false);
    coord.end("comp-a", "user");
    coord.end("comp-b", "mount");
  });

  test("seeded random interleaving preserves handover, reconnect-suppression, and lease-plan invariants", () => {
    const rng = mulberry32(0xc41a9001);
    const coord = createComputerControlCoordinator();
    const ids = ["comp-a", "comp-b"] as const;
    const state = {
      "comp-a": { fgCount: 0, lease: null as string | null, lastGen: 0, active: [] as Array<{ gen: number; source: "user" | "reconnect" | "mount" | "deactivate" }> },
      "comp-b": { fgCount: 0, lease: null as string | null, lastGen: 0, active: [] as Array<{ gen: number; source: "user" | "reconnect" | "mount" | "deactivate" }> },
    };
    let leaseSeq = 0;

    for (let step = 0; step < 300; step += 1) {
      const id = ids[Math.floor(rng() * ids.length)]!;
      const siblingId = id === "comp-a" ? "comp-b" : "comp-a";
      const s = state[id];
      const sib = state[siblingId];
      const roll = rng();

      if (roll < 0.28) {
        const source = rng() < 0.5 ? "user" : rng() < 0.5 ? "mount" : "deactivate";
        const control = source === "deactivate" ? false : rng() < 0.5;
        const plan = coord.plan(s.lease, control);
        if (!control) {
          expect(plan.releaseBeforeConnect).toBe(s.lease);
          expect(plan.acquireNewLease).toBe(false);
          s.lease = null;
        } else if (s.lease === null) {
          expect(plan.acquireNewLease).toBe(true);
          expect(plan.reuseLeaseId).toBeNull();
          leaseSeq += 1;
          s.lease = `lease-${leaseSeq}`;
        } else {
          expect(plan.acquireNewLease).toBe(false);
          expect(plan.reuseLeaseId).toBe(s.lease);
        }
        const gen = coord.begin(id, source);
        s.fgCount += 1;
        s.lastGen = gen;
        s.active.push({ gen, source });
        expect(coord.shouldIgnore(id, "reconnect")).toBe(true);
        // Sibling reconnect gate must remain completely independent.
        expect(coord.shouldIgnore(siblingId, "reconnect")).toBe(sib.fgCount > 0);
      } else if (roll < 0.52) {
        const ignored = coord.shouldIgnore(id, "reconnect");
        if (s.fgCount > 0) {
          expect(ignored).toBe(true);
        } else {
          expect(ignored).toBe(false);
          const gen = coord.begin(id, "reconnect");
          s.lastGen = gen;
          s.active.push({ gen, source: "reconnect" });
        }
      } else if (roll < 0.82 && s.active.length > 0) {
        const idx = Math.floor(rng() * s.active.length);
        const [done] = s.active.splice(idx, 1);
        if (done) {
          coord.end(id, done.source);
          if (done.source !== "reconnect") s.fgCount -= 1;
          expect(coord.shouldIgnore(id, "reconnect")).toBe(s.fgCount > 0);
        }
      } else if (roll < 0.94) {
        const prevSibGen = sib.lastGen;
        const sibWasCurrent = prevSibGen > 0 ? coord.isCurrent(siblingId, prevSibGen) : false;
        coord.markDisconnected(id);
        s.lease = null;
        expect(coord.wasDisconnected(id, s.lastGen)).toBe(true);
        if (prevSibGen > 0) {
          expect(coord.isCurrent(siblingId, prevSibGen)).toBe(sibWasCurrent);
        }
      } else {
        // Stale lease 409 recovery plan: clearing the dead lease yields acquireNewLease=true.
        s.lease = null;
        const recovery = coord.plan(s.lease, true);
        expect(recovery).toEqual({
          ignore: false,
          releaseBeforeConnect: null,
          reuseLeaseId: null,
          acquireNewLease: true,
        });
      }
    }
  });
});
