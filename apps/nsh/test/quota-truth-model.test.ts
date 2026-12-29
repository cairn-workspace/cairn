import { expect, test } from "nsh/test";
import type { MachineAccountEntry, MachineAccountWindow } from "../src/api/types";
import {
  accountQuotaBodyModel,
  accountQuotaBodyHeightPx,
  accountQuotaSlotCount,
  QUOTA_STACK_GAP_PX,
  showQuotaSyncingPlaceholder,
} from "../src/lib/accounts";

const WEEK = 7 * 24 * 3_600_000;

function weeklyWindow(): MachineAccountWindow {
  return {
    id: "gemini-weekly",
    name: "Gemini Weekly",
    usedPercent: 25,
    durationMs: WEEK,
    resetsAt: new Date(Date.now() + 3 * 24 * 3_600_000).toISOString(),
    scope: { kind: "models", name: "Gemini Models" },
  };
}

function expectSlotGeometryConsistent(account: MachineAccountEntry, now: number) {
  const m = accountQuotaBodyModel(account, true, now, "antigravity");
  const slotCount = m.kind === "rows" ? m.slots.length : m.slotCount;
  expect(slotCount).toBe(accountQuotaSlotCount(account, "antigravity"));
  return { model: m, bodyHeight: accountQuotaBodyHeightPx(slotCount, QUOTA_STACK_GAP_PX) };
}

test("non-refreshing quotaSync with cooldown renders bounded notice instead of endless spinner", () => {
  const now = Date.now();
  const acc: MachineAccountEntry = {
    id: "cooling",
    state: "signed-in",
    quotaSync: {
      refreshing: false,
      lastAttemptAt: now - 30_000,
      nextRetryAt: now + 30_000,
      lastError: "timeout",
    },
  };
  const { model, bodyHeight } = expectSlotGeometryConsistent(acc, now);
  expect(model.kind).toBe("notice");
  if (model.kind === "notice") {
    expect(model.noticeKind).toBe("cooldown");
    expect(model.retryAfterSec).toBe(30);
  }
  expect(showQuotaSyncingPlaceholder(acc, true, now)).toBe(false);
  expect(bodyHeight).toBe(accountQuotaBodyHeightPx(4, QUOTA_STACK_GAP_PX));
});

test("non-refreshing quotaSync after failure or idle renders notice without spinner", () => {
  const now = Date.now();
  const failed: MachineAccountEntry = {
    id: "failed",
    state: "signed-in",
    quotaSync: { refreshing: false, lastAttemptAt: now - 600_000, lastError: "failed" },
  };
  const failedModel = accountQuotaBodyModel(failed, true, now, "antigravity");
  expect(failedModel).toMatchObject({ kind: "notice", noticeKind: "failed", slotCount: 4 });
  expect(showQuotaSyncingPlaceholder(failed, true, now)).toBe(false);

  const idle: MachineAccountEntry = {
    id: "idle",
    state: "signed-in",
    quotaSync: { refreshing: false },
  };
  const idleModel = accountQuotaBodyModel(idle, true, now, "antigravity");
  expect(idleModel).toMatchObject({ kind: "notice", noticeKind: "idle", slotCount: 4 });
});

test("in-flight quotaSync or missing quotaSync keeps bounded syncing skeleton with identical height", () => {
  const now = Date.now();
  const refreshing: MachineAccountEntry = {
    id: "refreshing",
    state: "signed-in",
    quotaSync: { refreshing: true },
  };
  const legacy: MachineAccountEntry = { id: "legacy", state: "signed-in" };
  expect(accountQuotaBodyModel(refreshing, true, now, "antigravity").kind).toBe("syncing");
  expect(accountQuotaBodyModel(legacy, true, now, "antigravity").kind).toBe("syncing");
  expect(accountQuotaSlotCount(refreshing, "antigravity")).toBe(4);
});

test("cached live windows stay rendered as rows while runner is cooling down after a successful refresh", () => {
  const now = Date.now();
  const acc: MachineAccountEntry = {
    id: "has-cache",
    state: "signed-in",
    usage: { windows: [weeklyWindow()], updatedAt: now - 10_000 },
    quotaSync: { refreshing: false, nextRetryAt: now + 590_000 },
  };
  const m = accountQuotaBodyModel(acc, true, now, "antigravity");
  expect(m.kind).toBe("rows");
});

test("Antigravity Starter weekly-only tier renders 1 real slot and zero phantom dash rows", () => {
  const now = Date.now();
  const starter: MachineAccountEntry = {
    id: "starter",
    label: "xmon694@gmail.com",
    state: "signed-in",
    plan: "Antigravity Starter Quota",
    usage: { windows: [weeklyWindow()], updatedAt: now },
  };
  expect(accountQuotaSlotCount(starter, "antigravity")).toBe(1);
  const { model, bodyHeight } = expectSlotGeometryConsistent(starter, now);
  expect(model.kind).toBe("rows");
  if (model.kind === "rows") {
    expect(model.slots).toHaveLength(1);
    expect(model.slots[0]?.kind).toBe("line");
  }
  expect(bodyHeight).toBe(accountQuotaBodyHeightPx(1, QUOTA_STACK_GAP_PX));

  const pro: MachineAccountEntry = {
    id: "pro-partial",
    state: "signed-in",
    plan: "Google AI Pro",
    usage: { windows: [weeklyWindow()], updatedAt: now },
    quotaSync: { refreshing: false, partial: true },
  };
  expect(accountQuotaSlotCount(pro, "antigravity")).toBe(4);
  expect(accountQuotaBodyModel(pro, true, now, "antigravity").kind).toBe("rows");

  // Unknown plan with only a partial Gemini weekly window must NOT collapse schema to 1 slot.
  const unknownPartial: MachineAccountEntry = {
    id: "unknown-partial",
    state: "signed-in",
    usage: { windows: [weeklyWindow()], updatedAt: now },
  };
  expect(accountQuotaSlotCount(unknownPartial, "antigravity")).toBe(4);
});
