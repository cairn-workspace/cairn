import { expect, test } from "nsh/test";
import type { CairnMachine, MachineAccountEntry } from "../src/api/types";
import {
  accountQuotaBodyModel,
  antigravityPoolOfWindow,
  accountQuotaExhaustedNow,
  accountQuotaStatusTagKey,
  cachedQuotaWindowsAllExpired,
  accountQuotaBodyHeightPx,
  accountQuotaSlotCount,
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

function slotAt(model: ReturnType<typeof accountQuotaBodyModel>, index: number) {
  if (model.kind !== "rows") throw new Error("expected rows model");
  const slot = model.slots[index];
  if (!slot) throw new Error(`missing slot ${index} (len ${model.slots.length})`);
  return slot;
}

function lineAt(model: ReturnType<typeof accountQuotaBodyModel>, index: number) {
  const slot = slotAt(model, index);
  if (slot.kind !== "line") throw new Error(`expected line in slot ${index}, got ${slot.kind}`);
  return slot.line;
}

test("quota schema slot geometry and accountQuotaBodyModel form a schema-fixed state machine", () => {
  const now = Date.now();
  const past = new Date(now - HOUR).toISOString();
  const future = new Date(now + 2 * HOUR).toISOString();
  const futureWeek = new Date(now + 4 * 24 * HOUR).toISOString();

  expect(QUOTA_ROW_HEIGHT_PX).toBe(18);
  expect(QUOTA_STACK_GAP_PX).toBe(4);
  expect(accountQuotaBodyHeightPx(2, QUOTA_STACK_GAP_PX)).toBe(40);
  expect(accountQuotaBodyHeightPx(2, 0)).toBe(36);
  expect(accountQuotaBodyHeightPx(4, QUOTA_STACK_GAP_PX)).toBe(84);
  expect(accountQuotaBodyHeightPx(4, 0)).toBe(72);

  // Slot count is pure schema: Antigravity = 4 even before any window data arrives or when expired.
  expect(accountQuotaSlotCount({ id: "agy-empty", state: "signed-in" }, "antigravity")).toBe(4);
  expect(accountQuotaSlotCount({ id: "plain", state: "signed-in" }, "claude-code")).toBe(2);

  const unsupported = accountQuotaBodyModel({ id: "u", state: "signed-in" }, false, now, "antigravity");
  expect(unsupported).toMatchObject({ kind: "unsupported", slotCount: 4 });

  for (const state of ["expired", "needs-sign-in", "signed-out", "logged-out"]) {
    const m = accountQuotaBodyModel(
      { id: state, state, usage: { windows: [win("old", "5h", 100, 18_000_000, past)] } },
      true,
      now,
      "antigravity",
    );
    expect(m).toMatchObject({ kind: "auth", slotCount: 4 });
  }

  for (const acc of [
    { id: "s", state: "signed-in" },
    { id: "unknown", state: "unknown" },
    { id: "ec", state: "limited", usage: { windows: [win("old", "5h", 100, 18_000_000, past)] } },
  ] as MachineAccountEntry[]) {
    expect(accountQuotaBodyModel(acc, true, now, "antigravity")).toMatchObject({
      kind: "syncing",
      slotCount: 4,
    });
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
  const twoModel = accountQuotaBodyModel(two, true, now, "claude-code");
  expect(twoModel.kind).toBe("rows");
  expect(lineAt(twoModel, 0).id).toBe("5h");
  expect(lineAt(twoModel, 1).id).toBe("week");
  if (twoModel.kind === "rows") expect(twoModel.slots.length).toBe(2);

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
  const fourModel = accountQuotaBodyModel(four, true, now, "antigravity");
  expect(fourModel.kind).toBe("rows");
  if (fourModel.kind === "rows") expect(fourModel.slots.length).toBe(4);
  expect([0, 1, 2, 3].map((i) => lineAt(fourModel, i).id)).toEqual(["g-5h", "g-w", "c-5h", "c-w"]);

  // Shuffled server window order never swaps semantic positions or drops any window.
  const fw = four.usage?.windows ?? [];
  const fw0 = fw[0];
  const fw1 = fw[1];
  const fw2 = fw[2];
  const fw3 = fw[3];
  if (!fw0 || !fw1 || !fw2 || !fw3) throw new Error("expected 4 fixture windows");
  const shuffled: MachineAccountEntry = {
    ...four,
    usage: { windows: [fw3, fw2, fw1, fw0] },
  };
  const shuffledModel = accountQuotaBodyModel(shuffled, true, now, "antigravity");
  expect([0, 1, 2, 3].map((i) => lineAt(shuffledModel, i).id)).toEqual([
    "g-5h",
    "g-w",
    "c-5h",
    "c-w",
  ]);

  // Asymmetric partial pools: missing windows render placeholders in their OWN slot only.
  const mixedPartial: MachineAccountEntry = {
    id: "mixed-partial",
    state: "limited",
    usage: {
      windows: [
        { ...win("3p-5h", "5h", 25, 18_000_000, future), scope: { kind: "models", name: "Claude and GPT models" } },
        { ...win("gemini-weekly", "weekly", 0, WEEK, futureWeek), scope: { kind: "models", name: "Gemini Models" } },
      ],
    },
  };
  const mpModel = accountQuotaBodyModel(mixedPartial, true, now, "antigravity");
  expect(slotAt(mpModel, 0).kind).toBe("placeholder");
  expect(lineAt(mpModel, 1).id).toBe("gemini-weekly");
  expect(lineAt(mpModel, 2).id).toBe("3p-5h");
  expect(slotAt(mpModel, 3).kind).toBe("placeholder");

  // Both 5h windows expired while both weekly windows are still live: 5h slots empty in place, weekly untouched.
  const both5hExpired: MachineAccountEntry = {
    id: "both-5h-expired",
    state: "signed-in",
    usage: {
      windows: [
        { ...win("gemini-5h", "5h", 100, 18_000_000, past), scope: { kind: "models", name: "Gemini Models" } },
        { ...win("gemini-weekly", "weekly", 38, WEEK, futureWeek), scope: { kind: "models", name: "Gemini Models" } },
        { ...win("3p-5h", "5h", 100, 18_000_000, past), scope: { kind: "models", name: "Claude and GPT models" } },
        { ...win("3p-weekly", "weekly", 53, WEEK, futureWeek), scope: { kind: "models", name: "Claude and GPT models" } },
      ],
    },
  };
  const b5 = accountQuotaBodyModel(both5hExpired, true, now, "antigravity");
  expect(b5.kind).toBe("rows");
  if (b5.kind === "rows") expect(b5.slots.length).toBe(4);
  expect(slotAt(b5, 0).kind).toBe("placeholder");
  expect(lineAt(b5, 1).leftText).toBe("62");
  expect(slotAt(b5, 2).kind).toBe("placeholder");
  expect(lineAt(b5, 3).leftText).toBe("47");
  // Canonical labels stay identical between placeholder and live states.
  const b5s0 = slotAt(b5, 0);
  if (b5s0.kind !== "placeholder") throw new Error("expected placeholder slot 0");
  expect(b5s0.label).toBe(lineAt(fourModel, 0).label);

  // Unscoped Antigravity windows (missing pool scope/id tags) still render in visible slots, never dropped.
  const unscopedAgy: MachineAccountEntry = {
    id: "unscoped-agy",
    state: "signed-in",
    usage: {
      windows: [
        win("agy-weekly", "weekly", 10, WEEK, futureWeek),
        win("agy-5h", "5h", 20, 18_000_000, future),
      ],
    },
  };
  const us = accountQuotaBodyModel(unscopedAgy, true, now, "antigravity");
  if (us.kind === "rows") expect(us.slots.length).toBe(4);
  expect(lineAt(us, 0).id).toBe("agy-5h");
  expect(lineAt(us, 1).id).toBe("agy-weekly");
  expect(slotAt(us, 2).kind).toBe("placeholder");
  expect(slotAt(us, 3).kind).toBe("placeholder");

  // Claude Code single-pool windows named "claude" must NOT be treated as Antigravity 3p pool.
  expect(
    antigravityPoolOfWindow({ name: "five_hour", id: "claude-five-hour", usedPercent: 10, durationMs: 18_000_000 }),
  ).toBe(null);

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
  const partialModel = accountQuotaBodyModel(partialWeekly, true, now, "claude-code");
  expect(slotAt(partialModel, 0).kind).toBe("placeholder");
  expect(lineAt(partialModel, 1).id).toBe("week");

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
  const tsModel = accountQuotaBodyModel(twoShortNoWeekly, true, now, "claude-code");
  expect(lineAt(tsModel, 0).id).toBe("g-5h");
  expect(lineAt(tsModel, 1).id).toBe("c-5h");

  const oneShort: MachineAccountEntry = {
    id: "one-short",
    state: "signed-in",
    usage: { windows: [win("only-5h", "5h", 10, 18_000_000, future)] },
  };
  const osModel = accountQuotaBodyModel(oneShort, true, now, "claude-code");
  expect(lineAt(osModel, 0).id).toBe("only-5h");
  expect(slotAt(osModel, 1).kind).toBe("placeholder");
});
