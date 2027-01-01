import { expect, test } from "nsh/test";
import type { CairnMachine, MachineAccountEntry } from "../src/api/types";
import {
  accountDisplay,
  accountQuotaBodyModel,
  antigravityPoolOfWindow,
  accountQuotaExhaustedNow,
  accountQuotaStatusTagKey,
  cachedQuotaWindowsAllExpired,
  quotaLines,
} from "../src/lib/accounts";
import { modelQuotaBadgeText } from "../src/lib/model-quota";
import { buildTrayStatus } from "../src/lib/tray-status";

const HOUR = 3_600_000;
const WEEK = 604_800_000;
const PCT = String.fromCharCode(37);

function win(id: string, name: string, usedPercent: number, durationMs: number, resetsAt?: string) {
  return { id, name, usedPercent, durationMs, ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

test("quotaLines drops provably past reset windows, keeps missing-reset and epoch-sentinel windows", () => {
  const now = Date.now();
  const acc: MachineAccountEntry = {
    id: "a",
    state: "signed-in",
    usage: {
      windows: [
        win("past", "PastWindowLabel", 100, 18_000_000, new Date(now - 60_000).toISOString()),
        win("future", "FutureWindowLabel", 30, 18_000_000, new Date(now + 2 * HOUR).toISOString()),
        win("no-reset", "NoResetLabel", 100, 18_000_000),
        win("epoch", "EpochLabel", 0, WEEK, "1970-01-01T00:00:00Z"),
      ],
    },
  };
  const lines = quotaLines(acc, now);
  expect(lines.map((l) => l.left)).toEqual([70, 0, 100]);
  expect(lines[1]?.reset).toBe("");
  expect(cachedQuotaWindowsAllExpired(acc, now)).toBe(false);
});

test("expired-cache limited vs genuinely-limited vs healthy siblings never contaminate each other", () => {
  const now = Date.now();
  const past = new Date(now - 2 * HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();
  const expiredLimited: MachineAccountEntry = {
    id: "exp-limited",
    state: "limited",
    usage: { windows: [win("w1", "ExpiredFull", 100, 18_000_000, past)] },
  };
  const liveLimited: MachineAccountEntry = {
    id: "live-limited",
    state: "limited",
    usage: { windows: [win("w1", "LiveFull", 100, 18_000_000, future)] },
  };
  const healthy: MachineAccountEntry = {
    id: "healthy",
    state: "signed-in",
    usage: { windows: [win("w1", "Partial", 40, 18_000_000, future)] },
  };
  const neverChecked: MachineAccountEntry = { id: "never", state: "limited" };

  expect(quotaLines(expiredLimited, now).length).toBe(0);
  expect(cachedQuotaWindowsAllExpired(expiredLimited, now)).toBe(true);
  expect(accountQuotaExhaustedNow(expiredLimited, now)).toBe(false);

  expect(cachedQuotaWindowsAllExpired(liveLimited, now)).toBe(false);
  expect(accountQuotaExhaustedNow(liveLimited, now)).toBe(true);

  expect(accountQuotaExhaustedNow(healthy, now)).toBe(false);
  expect(cachedQuotaWindowsAllExpired(healthy, now)).toBe(false);

  expect(cachedQuotaWindowsAllExpired(neverChecked, now)).toBe(false);
  expect(accountQuotaExhaustedNow(neverChecked, now)).toBe(true);
});

test("Antigravity tray status shows weekly remaining, nothing for all-expired, exhausted only for live full", () => {
  const now = Date.now();
  const future = new Date(now + 3 * 86_400_000).toISOString();
  const past = new Date(now - HOUR).toISOString();
  const m1: CairnMachine = {
    id: "m1",
    name: "Runner One",
    online: true,
    capabilities: {
      osPlatform: "darwin",
      accounts: {
        antigravity: {
          accounts: [
            {
              id: "ag-weekly",
              identity: "weekly@example.com",
              state: "signed-in",
              usage: {
                windows: [
                  win("gemini-5h", "5h", 90, 18_000_000, future),
                  win("gemini-weekly", "Gemini Weekly", 20, WEEK, future),
                  win("3p-weekly", "3p Weekly", 45, WEEK, future),
                ],
              },
            },
            {
              id: "ag-expired",
              identity: "expired@example.com",
              state: "limited",
              usage: { windows: [win("gemini-weekly", "Gemini Weekly", 100, WEEK, past)] },
            },
          ],
        },
      },
    },
  };
  const m2: CairnMachine = {
    id: "m2",
    name: "Runner Two",
    online: true,
    capabilities: {
      osPlatform: "darwin",
      accounts: {
        antigravity: {
          accounts: [
            {
              id: "ag-live-full",
              identity: "full@example.com",
              state: "limited",
              usage: { windows: [win("gemini-weekly", "Gemini Weekly", 100, WEEK, future)] },
            },
          ],
        },
      },
    },
  };
  const status = buildTrayStatus({ catalog: [], machines: [m1, m2], hosts: [m1, m2], selfMachineId: "m1" });
  const byId = (needle: string) => status.accounts.find((a) => JSON.stringify(a).includes(needle));
  const weekly = byId("ag-weekly");
  const expired = byId("ag-expired");
  const liveFull = byId("ag-live-full");
  expect(weekly?.statusText).toBe("周 55" + PCT);
  expect(weekly?.tone).toBe("running");
  expect(expired?.statusText).toBe("");
  expect(expired?.tone).toBe("neutral");
  expect(liveFull?.statusText).toBe("额度用完");
  expect(liveFull?.tone).toBe("waiting");
});

test("accountQuotaStatusTagKey only tags live exhaustion or auth trouble, never expired-cache or partial limited", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();

  const liveFull: MachineAccountEntry = {
    id: "live-full",
    state: "limited",
    usage: { windows: [win("w", "Weekly", 100, WEEK, future)] },
  };
  expect(accountQuotaStatusTagKey(liveFull, now)).toBe("libAccounts.state.limited");

  const expiredCache: MachineAccountEntry = {
    id: "exp-cache",
    state: "limited",
    usage: { windows: [win("w", "Weekly", 100, WEEK, past)] },
  };
  expect(accountQuotaStatusTagKey(expiredCache, now)).toBeNull();

  const partialLimited: MachineAccountEntry = {
    id: "partial-lim",
    state: "limited",
    usage: { windows: [win("w", "5h", 60, 18_000_000, future)] },
  };
  expect(accountQuotaStatusTagKey(partialLimited, now)).toBeNull();
  expect(accountQuotaStatusTagKey({ id: "signed", state: "signed-in" }, now)).toBeNull();

  expect(accountQuotaStatusTagKey({ id: "e1", state: "expired" }, now)).toBe("libAccounts.state.expired");
  expect(accountQuotaStatusTagKey({ id: "e2", state: "needs-sign-in" }, now)).toBe("libAccounts.state.needsSignIn");
  expect(accountQuotaStatusTagKey({ id: "e3", state: "signed-out" }, now)).toBe("libAccounts.state.needsSignIn");
});

function shownRows(account: MachineAccountEntry, now: number): string[] {
  const m = accountQuotaBodyModel(account, true, now);
  return m.kind === "rows" ? m.rows.map((row) => row.id) : [m.kind];
}

const inPool = (w: ReturnType<typeof win>, name: string) => ({ ...w, scope: { kind: "models", name } });

test("an account without quota numbers shows nothing, whatever the reason", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const quotaSyncs: MachineAccountEntry["quotaSync"][] = [
    undefined,
    { refreshing: true },
    { refreshing: false },
    { refreshing: false, lastError: "auth" },
    { refreshing: false, lastError: "failed", nextRetryAt: now + 30_000 },
  ];
  for (const quotaSync of quotaSyncs) {
    for (const state of ["signed-in", "limited", "unknown"]) {
      const account: MachineAccountEntry = { id: "a", state, ...(quotaSync ? { quotaSync } : {}) };
      expect(shownRows(account, now)).toEqual(["none"]);
      const expired = { ...account, usage: { windows: [win("old", "5h", 100, 5 * HOUR, past)] } };
      expect(shownRows(expired, now)).toEqual(["none"]);
    }
  }
  const unsupported = accountQuotaBodyModel({ id: "u", state: "signed-in" }, false, now);
  expect(unsupported.kind).toBe("none");
});

test("a signed-out account offers the way back in", () => {
  const now = Date.now();
  for (const state of ["expired", "needs-sign-in", "signed-out", "logged-out"]) {
    expect(shownRows({ id: state, state }, now)).toEqual(["auth"]);
  }
});

test("only reported windows become rows, in one order", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();
  const windows = [
    inPool(win("3p-weekly", "weekly", 50, WEEK, future), "Claude and GPT models"),
    inPool(win("3p-5h", "5h", 40, 5 * HOUR, future), "Claude and GPT models"),
    inPool(win("gemini-weekly", "weekly", 30, WEEK, future), "Gemini Models"),
    inPool(win("gemini-5h", "5h", 20, 5 * HOUR, future), "Gemini Models"),
  ];
  const account: MachineAccountEntry = { id: "agy", state: "signed-in", usage: { windows } };
  const order = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
  expect(shownRows(account, now)).toEqual(order);
  expect(shownRows({ ...account, usage: { windows: [...windows].reverse() } }, now)).toEqual(order);

  const fiveHourOver = windows.map((w) => (w.id.endsWith("5h") ? { ...w, resetsAt: past } : w));
  expect(shownRows({ ...account, usage: { windows: fiveHourOver } }, now)).toEqual(["gemini-weekly", "3p-weekly"]);

  const claude = [win("5h", "5h", 35, 5 * HOUR, future), win("week", "weekly", 35, WEEK, future)];
  const opus = { ...win("opus", "weekly", 90, WEEK, future), scope: { kind: "model", name: "Opus" } };
  const m = accountQuotaBodyModel({ id: "c", state: "signed-in", usage: { windows: [opus, ...claude] } }, true, now);
  if (m.kind !== "rows") throw new Error("expected rows");
  expect(m.rows.map((r) => r.id)).toEqual(["5h", "week"]);
  expect(m.all.length).toBe(3);

  const credits: MachineAccountEntry = {
    id: "cb",
    state: "limited",
    usage: { windows: [win("credits", "Credits", 88.1, 30 * 24 * HOUR, future)] },
  };
  expect(shownRows(credits, now)).toEqual(["credits"]);
});

test("a used-up week hides the shorter windows it makes unusable", () => {
  const now = Date.now();
  const future = new Date(now + 2 * HOUR).toISOString();
  const windows = [
    inPool(win("gemini-5h", "5h", 0, 5 * HOUR), "Gemini Models"),
    inPool(win("gemini-weekly", "weekly", 88.3, WEEK, future), "Gemini Models"),
    inPool(win("3p-5h", "5h", 0, 5 * HOUR), "Claude and GPT models"),
    inPool(win("3p-weekly", "weekly", 100, WEEK, future), "Claude and GPT models"),
  ];
  expect(shownRows({ id: "a", state: "signed-in", usage: { windows } }, now)).toEqual([
    "gemini-5h",
    "gemini-weekly",
    "3p-weekly",
  ]);
  const opusUsedUp = [
    win("5h", "5h", 35, 5 * HOUR, future),
    { ...win("opus", "weekly", 100, WEEK, future), scope: { kind: "model", name: "Opus" } },
  ];
  expect(shownRows({ id: "b", state: "signed-in", usage: { windows: opusUsedUp } }, now)).toEqual(["5h", "opus"]);
});

test("a Claude Code window named claude is not in the Claude and GPT pool", () => {
  expect(antigravityPoolOfWindow(win("claude-five-hour", "five_hour", 10, 5 * HOUR))).toBe(null);
});

test("CodeBuddy and Doubao accounts show no quota anywhere", () => {
  const now = Date.now();
  const future = new Date(now + 24 * HOUR).toISOString();
  const account: MachineAccountEntry = {
    id: "a1",
    identity: "a1@example.com",
    state: "signed-in",
    usage: { windows: [win("credits", "Credits", 88.1, 30 * 24 * HOUR, future)] },
  };
  for (const vendor of ["codebuddy", "doubao"]) {
    expect(accountDisplay(account, vendor).supportsQuota).toBe(false);
    const machine: CairnMachine = {
      id: "m1",
      name: "Runner One",
      online: true,
      capabilities: { accounts: { [vendor]: { activeAccountId: "a1", accounts: [account] } } },
    };
    expect(modelQuotaBadgeText(vendor, "any-model", [machine], null, now)).toBe(null);
    const tray = buildTrayStatus({ catalog: [], machines: [machine], hosts: [machine], selfMachineId: "m1" });
    expect(JSON.stringify(tray.accounts)).not.toContain(PCT);
  }
  expect(accountDisplay(account, "claude").supportsQuota).toBe(true);
});
