import { expect, test } from "nsh/test";
import type { CairnMachine, MachineAccountEntry } from "../src/api/types";
import {
  accountQuotaBodyModel,
  accountQuotaExhaustedNow,
  accountQuotaStatusTagKey,
  cachedQuotaWindowsAllExpired,
  QUOTA_BODY_MODELS_HEIGHT_PX,
  QUOTA_BODY_SIDEBAR_HEIGHT_PX,
  QUOTA_ROW_HEIGHT_PX,
  QUOTA_STACK_GAP_PX,
  quotaLines,
  showQuotaSyncingPlaceholder,
} from "../src/lib/accounts";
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

test("Antigravity tray status shows weekly remaining, neutral syncing for all-expired, exhausted only for live full", () => {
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
  expect(expired?.statusText).toBe("同步中");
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

test("showQuotaSyncingPlaceholder never replaces visible bars, skips non-quota vendors and auth trouble", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();

  const healthy: MachineAccountEntry = {
    id: "ok",
    state: "signed-in",
    usage: { windows: [win("w", "5h", 20, 18_000_000, future)] },
  };
  expect(showQuotaSyncingPlaceholder(healthy, true, now)).toBe(false);

  const liveFullWithWindows: MachineAccountEntry = {
    id: "lf",
    state: "limited",
    usage: { windows: [win("w", "Weekly", 100, WEEK, future)] },
  };
  expect(showQuotaSyncingPlaceholder(liveFullWithWindows, true, now)).toBe(false);

  const expiredCacheLimited: MachineAccountEntry = {
    id: "ec",
    state: "limited",
    usage: { windows: [win("w", "Weekly", 100, WEEK, past)] },
  };
  expect(showQuotaSyncingPlaceholder(expiredCacheLimited, true, now)).toBe(true);

  expect(showQuotaSyncingPlaceholder({ id: "never", state: "signed-in" }, true, now)).toBe(true);
  expect(showQuotaSyncingPlaceholder({ id: "never-nonquota", state: "signed-in" }, false, now)).toBe(false);
  expect(showQuotaSyncingPlaceholder({ id: "expired-auth", state: "expired" }, true, now)).toBe(false);
  expect(showQuotaSyncingPlaceholder({ id: "needs-signin", state: "needs-sign-in" }, true, now)).toBe(false);
  expect(
    showQuotaSyncingPlaceholder(
      { id: "expired-auth-stale", state: "expired", usage: { windows: [win("w", "Weekly", 100, WEEK, past)] } },
      true,
      now,
    ),
  ).toBe(false);
});

test("quota slot geometry constants and accountQuotaBodyModel form a single fixed-height state machine", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();
  const futureWeek = new Date(now + 4 * 24 * HOUR).toISOString();

  expect(QUOTA_ROW_HEIGHT_PX).toBe(18);
  expect(QUOTA_STACK_GAP_PX).toBe(4);
  expect(QUOTA_BODY_MODELS_HEIGHT_PX).toBe(2 * QUOTA_ROW_HEIGHT_PX + QUOTA_STACK_GAP_PX);
  expect(QUOTA_BODY_MODELS_HEIGHT_PX).toBe(40);
  expect(QUOTA_BODY_SIDEBAR_HEIGHT_PX).toBe(2 * QUOTA_ROW_HEIGHT_PX);
  expect(QUOTA_BODY_SIDEBAR_HEIGHT_PX).toBe(36);

  expect(accountQuotaBodyModel({ id: "u", state: "signed-in" }, false, now)).toEqual({ kind: "unsupported" });

  for (const state of ["expired", "needs-sign-in", "signed-out", "logged-out"]) {
    const m = accountQuotaBodyModel(
      { id: state, state, usage: { windows: [win("old", "5h", 100, 18_000_000, past)] } },
      true,
      now,
    );
    expect(m.kind).toBe("auth");
  }

  for (const acc of [
    { id: "s", state: "signed-in" },
    { id: "unknown", state: "unknown" },
    { id: "ec", state: "limited", usage: { windows: [win("old", "5h", 100, 18_000_000, past)] } },
  ] as MachineAccountEntry[]) {
    expect(accountQuotaBodyModel(acc, true, now).kind).toBe("syncing");
  }

  const two: MachineAccountEntry = {
    id: "two",
    state: "signed-in",
    usage: {
      windows: [
        win("5h", "5h", 35, 18_000_000, future),
        win("week", "weekly", 35, WEEK, futureWeek),
      ],
    },
  };
  const twoModel = accountQuotaBodyModel(two, true, now);
  if (twoModel.kind !== "rows") throw new Error("expected rows model for 2 windows");
  expect(twoModel.slot0).toMatchObject({ kind: "line", line: { id: "5h" } });
  expect(twoModel.slot1).toMatchObject({ kind: "line", line: { id: "week" } });
  expect(twoModel.allLines.length).toBe(2);

  const four: MachineAccountEntry = {
    id: "four",
    state: "signed-in",
    usage: {
      windows: [
        { ...win("g-5h", "g5h", 20, 18_000_000, future), scope: { kind: "models", name: "Gemini Models" } },
        { ...win("g-w", "gw", 30, WEEK, futureWeek), scope: { kind: "models", name: "Gemini Models" } },
        { ...win("c-5h", "c5h", 40, 18_000_000, future), scope: { kind: "models", name: "Claude and GPT models" } },
        { ...win("c-w", "cw", 50, WEEK, futureWeek), scope: { kind: "models", name: "Claude and GPT models" } },
      ],
    },
  };
  const fourModel = accountQuotaBodyModel(four, true, now);
  if (fourModel.kind !== "rows") throw new Error("expected rows model for 4 windows");
  expect(fourModel.slot0).toMatchObject({ kind: "line", line: { id: "g-5h" } });
  expect(fourModel.slot1).toMatchObject({ kind: "line", line: { id: "g-w" } });
  expect(fourModel.allLines.map((l) => l.id)).toEqual(["g-5h", "g-w", "c-5h", "c-w"]);

  const partialWeekly: MachineAccountEntry = {
    id: "partial",
    state: "limited",
    usage: {
      windows: [
        win("5h", "5h", 100, 18_000_000, past),
        win("week", "weekly", 35, WEEK, futureWeek),
      ],
    },
  };
  const partialModel = accountQuotaBodyModel(partialWeekly, true, now);
  if (partialModel.kind !== "rows") throw new Error("expected rows model for partial weekly");
  expect(partialModel.slot0.kind).toBe("placeholder");
  expect(partialModel.slot1).toMatchObject({ kind: "line", line: { id: "week" } });

  const twoShortNoWeekly: MachineAccountEntry = {
    id: "two-short",
    state: "signed-in",
    usage: {
      windows: [
        win("g-5h", "g5h", 10, 18_000_000, future),
        win("c-5h", "c5h", 20, 18_000_000, future),
      ],
    },
  };
  const tsModel = accountQuotaBodyModel(twoShortNoWeekly, true, now);
  if (tsModel.kind !== "rows") throw new Error("expected rows model for two short windows");
  expect(tsModel.slot0).toMatchObject({ kind: "line", line: { id: "g-5h" } });
  expect(tsModel.slot1).toMatchObject({ kind: "line", line: { id: "c-5h" } });

  const oneShort: MachineAccountEntry = {
    id: "one-short",
    state: "signed-in",
    usage: { windows: [win("only-5h", "5h", 10, 18_000_000, future)] },
  };
  const osModel = accountQuotaBodyModel(oneShort, true, now);
  if (osModel.kind !== "rows") throw new Error("expected rows model for single short window");
  expect(osModel.slot0).toMatchObject({ kind: "line", line: { id: "only-5h" } });
  expect(osModel.slot1.kind).toBe("placeholder");
});
