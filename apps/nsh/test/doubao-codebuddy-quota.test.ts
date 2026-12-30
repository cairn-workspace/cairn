import { expect, test } from "nsh/test";
import type { MachineAccountEntry, MachineAccountWindow } from "../src/api/types";
import { setLocale } from "../src/i18n";
import {
  accountQuotaBodyHeightPx,
  accountQuotaBodyModel,
  accountQuotaSlotCount,
  QUOTA_ROW_HEIGHT_PX,
  QUOTA_STACK_GAP_PX,
} from "../src/lib/accounts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

function win(id: string, label: string, usedPercent: number, durationMs?: number): MachineAccountWindow {
  return {
    id,
    name: label,
    usedPercent,
    ...(durationMs !== undefined ? { durationMs } : {}),
    resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
    scope: { kind: "account" },
  };
}

function geometryOf(account: MachineAccountEntry, vendor: string, now: number, gap: number) {
  const m = accountQuotaBodyModel(account, true, now, vendor);
  const innerCount = m.kind === "rows" ? m.slots.length : m.slotCount;
  const outerCount = accountQuotaSlotCount(account, vendor, now);
  expect(innerCount).toBe(outerCount);
  const outerHeight = accountQuotaBodyHeightPx(outerCount, gap);
  const innerHeight = innerCount * QUOTA_ROW_HEIGHT_PX + Math.max(0, innerCount - 1) * gap;
  expect(innerHeight).toBe(outerHeight);
  return m;
}

test("CodeBuddy single credits cycle renders one real window and never invents a weekly placeholder (#8091)", () => {
  setLocale("zh-CN");
  const now = Date.now();
  const monthly: MachineAccountEntry = {
    id: "cb-month",
    state: "signed-in",
    usage: { updatedAt: now, windows: [win("credits", "套餐周期额度", 22, MONTH)] },
  };
  expect(accountQuotaSlotCount(monthly, "codebuddy", now)).toBe(1);
  const m1 = geometryOf(monthly, "codebuddy", now, QUOTA_STACK_GAP_PX);
  expect(m1.kind).toBe("rows");
  if (m1.kind === "rows") {
    expect(m1.slots).toHaveLength(1);
    const slot = m1.slots[0];
    expect(slot?.kind).toBe("line");
    if (slot?.kind === "line") {
      expect(slot.line.label).toBe("每月");
      expect(slot.line.label).not.toBe("每周");
      expect(slot.line.label).not.toBe("5 小时");
    }
  }

  const fiveHourCycle: MachineAccountEntry = {
    id: "cb-5h",
    state: "signed-in",
    usage: { updatedAt: now, windows: [win("credits", "周期额度", 40, 5 * HOUR)] },
  };
  const m2 = geometryOf(fiveHourCycle, "codebuddy", now, QUOTA_STACK_GAP_PX);
  expect(m2.kind).toBe("rows");
  if (m2.kind === "rows") {
    const slot = m2.slots[0];
    expect(slot?.kind === "line" ? slot.line.label : "").toBe("5 小时");
  }

  const emptyCb: MachineAccountEntry = {
    id: "cb-empty",
    state: "signed-in",
    quotaSync: { refreshing: false, lastError: "failed", nextRetryAt: now + 30_000 },
  };
  expect(accountQuotaSlotCount(emptyCb, "codebuddy", now)).toBe(1);
  const m3 = geometryOf(emptyCb, "codebuddy", now, QUOTA_STACK_GAP_PX);
  expect(m3.kind).toBe("notice");

  // Sibling negative controls: Claude keeps its real 5h+weekly schema and Antigravity keeps 4 slots.
  const claudeOne: MachineAccountEntry = {
    id: "claude-1",
    state: "signed-in",
    usage: { updatedAt: now, windows: [win("5h", "Claude 5h", 10, 5 * HOUR)] },
  };
  const mc = geometryOf(claudeOne, "claude-code", now, QUOTA_STACK_GAP_PX);
  expect(accountQuotaSlotCount(claudeOne, "claude-code", now)).toBe(2);
  expect(mc.kind).toBe("rows");
  if (mc.kind === "rows") {
    expect(mc.slots).toHaveLength(2);
    expect(mc.slots[1]?.kind).toBe("placeholder");
  }
  expect(accountQuotaSlotCount({ id: "agy", state: "signed-in" }, "antigravity", now)).toBe(4);
});

test("Doubao without web cookie shows actionable webAuth notice before cooldown and never endless syncing (#8091)", () => {
  setLocale("zh-CN");
  const now = Date.now();
  const authErr: MachineAccountEntry = {
    id: "db-auth",
    state: "signed-in",
    quotaSync: { refreshing: false, lastAttemptAt: now - 5_000, nextRetryAt: now + 55_000, lastError: "auth" },
  };
  const ma = geometryOf(authErr, "doubao", now, QUOTA_STACK_GAP_PX);
  expect(ma.kind).toBe("notice");
  if (ma.kind === "notice") expect(ma.noticeKind).toBe("webAuth");

  const legacyNoSync: MachineAccountEntry = { id: "db-legacy", state: "signed-in" };
  const ml = geometryOf(legacyNoSync, "doubao", now, QUOTA_STACK_GAP_PX);
  expect(ml.kind).toBe("notice");
  if (ml.kind === "notice") expect(ml.noticeKind).toBe("webAuth");

  const refreshing: MachineAccountEntry = {
    id: "db-ref",
    state: "signed-in",
    quotaSync: { refreshing: true },
  };
  expect(geometryOf(refreshing, "doubao", now, QUOTA_STACK_GAP_PX).kind).toBe("syncing");

  const loaded: MachineAccountEntry = {
    id: "db-loaded",
    state: "signed-in",
    usage: {
      updatedAt: now,
      windows: [win("w5", "5小时额度", 15, 5 * HOUR), win("ww", "每周额度", 30, WEEK)],
    },
    quotaSync: { refreshing: true, lastAttemptAt: now },
  };
  const mLoaded = geometryOf(loaded, "doubao", now, QUOTA_STACK_GAP_PX);
  expect(mLoaded.kind).toBe("rows");
  expect(geometryOf(loaded, "doubao", now, 0)).toBeTruthy();
  expect(accountQuotaSlotCount(loaded, "doubao", now)).toBe(2);
});

test("locale-independent slot counts and seeded interleaving geometry across sibling vendors", () => {
  const now = Date.now();
  let seed = 0x1234abcd;
  const rand = (max: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed % max;
  };
  for (const locale of ["zh-CN", "en-US"] as const) {
    setLocale(locale);
    for (let step = 0; step < 120; step += 1) {
      const winCount = rand(4);
      const windows = Array.from({ length: winCount }, (_, i) =>
        win(`w-${i}`, `周期 ${i}`, rand(90), i % 2 === 0 ? 5 * HOUR : WEEK),
      );
      const refreshing = rand(3) === 0;
      const lastError = rand(4) === 0 ? "auth" : undefined;
      const cb: MachineAccountEntry = {
        id: "sib-cb",
        state: "signed-in",
        ...(winCount === 1 ? { usage: { updatedAt: now, windows } } : {}),
        quotaSync: { refreshing, ...(lastError ? { lastError } : {}) },
      };
      const db: MachineAccountEntry = {
        id: "sib-db",
        state: "signed-in",
        ...(winCount > 0 ? { usage: { updatedAt: now, windows } } : {}),
        ...(rand(5) === 0 ? {} : { quotaSync: { refreshing, ...(lastError ? { lastError } : {}) } }),
      };
      const mc = geometryOf(cb, "codebuddy", now, QUOTA_STACK_GAP_PX);
      if (mc.kind === "rows") {
        for (const s of mc.slots) {
          if (s.kind === "placeholder") expect(s.label).not.toBe("每周");
          if (s.kind === "placeholder") expect(s.label).not.toBe("Weekly");
        }
      }
      const md = geometryOf(db, "doubao", now, 0);
      if (md.kind === "syncing") expect(db.quotaSync?.refreshing).toBe(true);
    }
  }
});
