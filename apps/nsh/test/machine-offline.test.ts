import { expect, test } from "nsh/test";
import { setLocale } from "../src/i18n";
import { extractRunnerOfflineNotice, machineActivity } from "../src/lib/format";
import {
  machineOfflineAgeLabel,
  machineOfflineCheckHint,
  machineOfflineLabel,
  normalizeOfflineReason,
  runnerOfflineTitle,
} from "../src/lib/machine-offline";

test("normalizeOfflineReason keeps closed, asleep, connection_lost and rejects unknown values", () => {
  expect(normalizeOfflineReason("closed")).toBe("closed");
  expect(normalizeOfflineReason("asleep")).toBe("asleep");
  expect(normalizeOfflineReason("connection_lost")).toBe("connection_lost");
  expect(normalizeOfflineReason("unknown")).toBe(null);
  expect(normalizeOfflineReason(null)).toBe(null);
});

test("machineOfflineLabel, age label, check hint, and runnerOfflineTitle format all three reasons in EN and ZH", () => {
  setLocale("en-US");
  expect(machineOfflineLabel("closed")).toBe("Closed");
  expect(machineOfflineLabel("asleep")).toBe("Asleep");
  expect(machineOfflineLabel("connection_lost")).toBe("Connection lost");
  expect(machineOfflineLabel(null)).toBe("Offline");

  expect(machineOfflineAgeLabel("closed", "3m ago")).toBe("Closed · 3m ago");
  expect(machineOfflineAgeLabel("asleep", "5m ago")).toBe("Asleep · 5m ago");
  expect(machineOfflineAgeLabel("connection_lost", "2m ago")).toBe("Connection lost · 2m ago");

  expect(machineOfflineCheckHint("closed")).toBe(null);
  expect(machineOfflineCheckHint("asleep")).toBe(null);
  expect(machineOfflineCheckHint("connection_lost")).toContain("asleep");
  expect(machineOfflineCheckHint("connection_lost")).toContain("network");
  expect(machineOfflineCheckHint("connection_lost")).toContain("power");

  expect(runnerOfflineTitle("Mac mini", "closed")).toBe("Mac mini was closed");
  expect(runnerOfflineTitle("Mac mini", "asleep")).toBe("Mac mini went to sleep");
  expect(runnerOfflineTitle("Mac mini", "connection_lost")).toBe("Lost connection to Mac mini");

  setLocale("zh-CN");
  expect(machineOfflineLabel("closed")).toBe("已关闭");
  expect(machineOfflineLabel("asleep")).toBe("已休眠");
  expect(machineOfflineLabel("connection_lost")).toBe("连接中断");
  expect(machineOfflineCheckHint("connection_lost")).toContain("休眠");
  expect(machineOfflineCheckHint("connection_lost")).toContain("断网");
  expect(machineOfflineCheckHint("connection_lost")).toContain("断电");
  setLocale("en-US");
});

test("machineActivity and extractRunnerOfflineNotice propagate offlineReason", () => {
  setLocale("en-US");
  const fiveMinAgo = Date.now() - 5 * 60 * 1000;
  expect(
    machineActivity({
      id: "m1",
      online: false,
      offlineReason: "closed",
      lastSeenAt: fiveMinAgo,
    }),
  ).toBe("Closed · 5m ago");
  expect(
    machineActivity({
      id: "m2",
      online: false,
      offlineReason: "asleep",
      lastSeenAt: fiveMinAgo,
    }),
  ).toBe("Asleep · 5m ago");
  expect(
    machineActivity({
      id: "m3",
      online: false,
      offlineReason: "connection_lost",
      lastSeenAt: fiveMinAgo,
    }),
  ).toBe("Connection lost · 5m ago");

  const notice = extractRunnerOfflineNotice(
    JSON.stringify({
      kind: "runner_offline",
      machineId: "m3",
      machineName: "Studio",
      lastSeenAt: fiveMinAgo,
      offlineReason: "connection_lost",
      todos: [],
      backAt: null,
      recoveredAt: null,
    }),
  );
  expect(notice?.offlineReason).toBe("connection_lost");
});
