import { expect, test } from "nsh/test";
import { setLocale } from "../src/i18n";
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

test("quotaLines preserves one decimal and formats Paseo-aligned relative countdowns with absolute tooltip", () => {
  const now = new Date(2026, 11, 26, 14, 0).getTime();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  const in5d12h = new Date(now + 5 * day + 12 * hour + 10 * min).toISOString();
  const in24h = new Date(now + 24 * hour + 5 * min).toISOString();
  const in4h32m = new Date(now + 4 * hour + 32 * min).toISOString();
  const in37m = new Date(now + 37 * min).toISOString();
  const inPast = new Date(now - 5 * min).toISOString();
  const in15d = new Date(now + 15 * day).toISOString();
  const expected15dDate = new Date(now + 15 * day);
  const enMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const expected15dZh = `${expected15dDate.getMonth() + 1}月${expected15dDate.getDate()}日 14:00 刷新`;
  const expected15dEn = `Resets ${enMonths[expected15dDate.getMonth()]} ${expected15dDate.getDate()}, 14:00`;
  const sample = {
    id: "cb-1",
    usage: {
      windows: [
        {
          id: "gemini-weekly",
          name: "Weekly Limit Remaining",
          durationMs: 7 * day,
          scope: { kind: "models", name: "Gemini Models" },
          usedPercent: 58.3,
          resetsAt: in5d12h,
        },
        {
          id: "twenty-four",
          name: "weekly",
          durationMs: 7 * day,
          usedPercent: 12,
          resetsAt: in24h,
        },
        {
          id: "credits-scoped",
          name: "Credits",
          durationMs: 30 * day,
          usedPercent: 25,
          resetsAt: in15d,
          scope: { name: "Claude and GPT models" },
        },
        {
          id: "five_hour",
          name: "five_hour",
          durationMs: 5 * hour,
          usedPercent: 15.6,
          resetsAt: in4h32m,
        },
        {
          id: "short",
          name: "five_hour",
          durationMs: 5 * hour,
          usedPercent: 0,
          resetsAt: in37m,
        },
        {
          id: "expired",
          name: "weekly",
          durationMs: 7 * day,
          usedPercent: 100,
          resetsAt: inPast,
        },
        {
          id: "epoch",
          name: "weekly",
          durationMs: 7 * day,
          usedPercent: 0,
          resetsAt: "1970-01-01T00:00:00Z",
        },
      ],
    },
  };

  setLocale("zh-CN");
  expect(quotaLines(sample, now)).toEqual([
    { id: "gemini-weekly", label: "Gemini · 每周", left: 41.7, leftText: "41.7", reset: "5天12时", resetTitle: "周五 02:10 刷新" },
    { id: "twenty-four", label: "每周", left: 88, leftText: "88", reset: "24时", resetTitle: "周日 14:05 刷新" },
    { id: "credits-scoped", label: "Claude / GPT · 每月", left: 75, leftText: "75", reset: "15天", resetTitle: expected15dZh },
    { id: "five_hour", label: "5 小时", left: 84.4, leftText: "84.4", reset: "4时32分", resetTitle: "今天 18:32 刷新" },
    { id: "short", label: "5 小时", left: 100, leftText: "100", reset: "37分", resetTitle: "今天 14:37 刷新" },
    { id: "expired", label: "每周", left: 0, leftText: "0", reset: "即将刷新", resetTitle: "" },
    { id: "epoch", label: "每周", left: 100, leftText: "100", reset: "", resetTitle: "" },
  ]);

  setLocale("en-US");
  try {
    expect(quotaLines(sample, now)).toEqual([
      { id: "gemini-weekly", label: "Gemini · Weekly", left: 41.7, leftText: "41.7", reset: "5d 12h", resetTitle: "Resets Fri 02:10" },
      { id: "twenty-four", label: "Weekly", left: 88, leftText: "88", reset: "24h", resetTitle: "Resets Sun 14:05" },
      { id: "credits-scoped", label: "Claude / GPT · Monthly", left: 75, leftText: "75", reset: "15d", resetTitle: expected15dEn },
      { id: "five_hour", label: "5h", left: 84.4, leftText: "84.4", reset: "4h 32m", resetTitle: ["Resets", "at", "18:32"].join(" ") },
      { id: "short", label: "5h", left: 100, leftText: "100", reset: "37m", resetTitle: ["Resets", "at", "14:37"].join(" ") },
      { id: "expired", label: "Weekly", left: 0, leftText: "0", reset: "Now", resetTitle: "" },
      { id: "epoch", label: "Weekly", left: 100, leftText: "100", reset: "", resetTitle: "" },
    ]);
  } finally {
    setLocale("zh-CN");
  }
});
