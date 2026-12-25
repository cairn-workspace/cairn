import { expect, test } from "nsh/test";
import { accountDisplay, quotaLines } from "../src/lib/accounts";
import { deviceKind, linuxDistroLabel } from "../src/lib/system-icons";

test("the system decides the device picture first, the name only refines a Mac or a device that reports no system", () => {
  expect(deviceKind("Ian’s Mac mini", "darwin")).toBe("mac-mini");
  expect(deviceKind("xmon's MacBook Air", "darwin")).toBe("macbook-air");
  expect(deviceKind("studio-box", "darwin")).toBe("mac");
  expect(deviceKind("my iPhone tether", "darwin")).toBe("mac");
  expect(deviceKind("mac-mini-clone", "linux")).toBe("linux");
  expect(deviceKind("tw-dev", "linux", "ubuntu")).toBe("ubuntu");
  expect(deviceKind("build-box", "linux", "arch")).toBe("arch");
  expect(deviceKind("tumble", "linux", "opensuse-tumbleweed")).toBe("opensuse");
  expect(deviceKind("mystery", "linux", "unknown-os")).toBe("linux");
  expect(linuxDistroLabel("ubuntu")).toBe("Ubuntu");
  expect(linuxDistroLabel("arch")).toBe("Arch Linux");
  expect(linuxDistroLabel(undefined)).toBe("Linux");
  expect(deviceKind("work", "win32")).toBe("windows");
  expect(deviceKind("iPhone")).toBe("iphone");
  expect(deviceKind("Pixel 9")).toBe("android");
  expect(deviceKind("Mac 桌面端")).toBe("mac");
  expect(deviceKind("living room")).toBe(null);
});

test("accountDisplay hides raw numeric IDs, promotes custom labels, and marks quota support", () => {
  expect(accountDisplay({ id: "a", identity: "ID 123456", label: "豆包" }, "doubao")).toEqual({
    primary: "豆包",
    secondary: null,
    supportsQuota: true,
  });
  expect(accountDisplay({ id: "a2", identity: null, label: "Devin" }, "devin").supportsQuota).toBe(false);
  expect(accountDisplay({ id: "b", identity: "me@example.com", label: "工作号" }, "codex")).toEqual({
    primary: "工作号",
    secondary: "me@example.com",
    supportsQuota: true,
  });
  expect(accountDisplay({ id: "c", identity: "me@example.com", label: "Claude" }, "claude")).toEqual({
    primary: "me@example.com",
    secondary: null,
    supportsQuota: true,
  });
  expect(accountDisplay({ id: "d", identity: null, label: "CodeBuddy" }, "codebuddy").supportsQuota).toBe(true);
});

test("quotaLines labels monthly windows and formats multi-day reset dates as M/D", () => {
  const jan7 = new Date(2027, 0, 7, 22, 43).toISOString();
  const mar1 = new Date(2027, 2, 1, 9, 5).toISOString();
  const fiveHourAt = new Date(2026, 11, 23, 18, 30).toISOString();
  const weeklyAt = new Date(2026, 11, 29, 10, 0).toISOString();
  const fifteenDaysOut = new Date(Date.now() + 15 * 86_400_000);
  const fifteenDaysLabel = `${fifteenDaysOut.getMonth() + 1}/${fifteenDaysOut.getDate()}`;

  expect(
    quotaLines({
      id: "cb-1",
      usage: {
        windows: [
          {
            id: "credits",
            name: "Credits",
            durationMs: 2_678_399_000,
            usedPercent: 93,
            resetsAt: jan7,
          },
          {
            id: "credits-feb",
            name: "Credits",
            durationMs: 2_419_199_000,
            usedPercent: 12,
            resetsAt: mar1,
          },
          {
            id: "credits-scoped",
            name: "Credits",
            durationMs: 2_592_000_000,
            usedPercent: 25,
            resetsAt: jan7,
            scope: { name: "Claude and GPT models" },
          },
          {
            id: "monthly",
            name: "monthly",
            usedPercent: 40,
            resetsAt: fifteenDaysOut.toISOString(),
          },
          {
            id: "five_hour",
            name: "five_hour",
            durationMs: 18_000_000,
            usedPercent: 22,
            resetsAt: fiveHourAt,
          },
          {
            id: "weekly",
            name: "weekly",
            durationMs: 604_800_000,
            usedPercent: 50,
            resetsAt: weeklyAt,
          },
        ],
      },
    }),
  ).toEqual([
    { id: "credits", label: "每月", left: 7, reset: "1/7" },
    { id: "credits-feb", label: "每月", left: 88, reset: "3/1" },
    { id: "credits-scoped", label: "Claude / GPT · 每月", left: 75, reset: "1/7" },
    { id: "monthly", label: "每月", left: 60, reset: fifteenDaysLabel },
    { id: "five_hour", label: "5 小时", left: 78, reset: "18:30" },
    { id: "weekly", label: "每周", left: 50, reset: "12/29" },
  ]);
});
