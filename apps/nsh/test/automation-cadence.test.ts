import { expect, test } from "nsh/test";
import { AUTOMATION_TEMPLATES } from "../src/data/automation-templates";
import {
  automationTitle,
  cadenceCron,
  DEFAULT_CADENCE,
  describeCadence,
  describeSchedule,
  deviceZone,
  EVERY_DAY,
  MINUTE_STEPS,
  nextRun,
  parseCadence,
  scheduleState,
} from "../src/lib/automation-cadence";
import { GLYPHS } from "../src/ui/glyph-registry";

test("a cadence survives the trip through cron", () => {
  for (const t of AUTOMATION_TEMPLATES) {
    expect(cadenceCron(parseCadence(cadenceCron(t.cadence))!)).toBe(cadenceCron(t.cadence));
    expect(GLYPHS[t.icon] === undefined).toBe(false);
  }
  expect(cadenceCron(DEFAULT_CADENCE)).toBe("0 9 * * 1-5");
  expect(cadenceCron({ ...DEFAULT_CADENCE, every: "hours", hours: 2, days: [0, 1, 2, 3, 4, 5, 6] })).toBe("0 */2 * * *");
});

test("schedules read as plain Chinese", () => {
  expect(describeCadence(parseCadence("30 8 * * 1-5")!)).toBe("工作日 08:30");
  expect(describeCadence(parseCadence("0 */2 * * 1-5")!)).toBe("工作日每 2 小时");
  expect(describeCadence(parseCadence("0 10 * * 1,3")!)).toBe("每周一、三 10:00");
  expect(describeSchedule({ kind: "cron", cron: "15 * * * *" })).toBe("每小时，第 15 分钟");
  expect(cadenceCron(parseCadence("15 */4 * * *")!)).toBe("15 */4 * * *");
  expect(describeSchedule({ kind: "cron", cron: "0 9 1 * *" })).toBe("Cron 0 9 1 * *");
  expect(describeSchedule({ kind: "daily", at: new Date(2026, 0, 1, 1, 5).getTime(), tz: "Mars/Olympus" })).toBe("每天 01:05");
  expect(describeSchedule({ kind: "cron", cron: "0 9 * * 1-5", tz: "Mars/Olympus" })).toBe("工作日 09:00（Mars/Olympus 时间）");
  expect(describeSchedule({ kind: "cron", cron: "0 9 * * 1-5", tz: deviceZone() })).toBe("工作日 09:00");
  expect(describeSchedule({ kind: "webhook" })).toBe("收到 Webhook 时");
  expect(automationTitle("\n# 写站会\n内容")).toBe("写站会");
});

test("a schedule says what comes next, or why it stopped", () => {
  const now = new Date(2026, 5, 1, 12, 0).getTime();
  const base = { kind: "cron", enabled: true, nextRunAt: null, lastRunAt: null, lastRunStatus: null, lastRunError: null, pausedReason: null };
  const say = (over: object) => scheduleState({ ...base, ...over }, now);
  expect(say({ nextRunAt: new Date(2026, 5, 2, 9, 0).getTime() })).toEqual({ text: "下次 明天 09:00", failed: false });
  expect(say({ kind: "once", lastRunAt: now, lastRunStatus: "completed" })).toEqual({ text: "已运行", failed: false });
  expect(say({ kind: "once", nextRunAt: now + 1 })).toEqual({ text: "", failed: false });
  expect(say({ enabled: false })).toEqual({ text: "已关闭", failed: false });
  expect(say({ enabled: false, pausedReason: "human_takeover" })).toEqual({ text: "你接管了对话，已暂停", failed: false });
  expect(say({ enabled: false, pausedReason: "retry_cap", lastRunError: "没有在线的电脑" })).toEqual({ text: "连续失败，已暂停：没有在线的电脑", failed: true });
  expect(say({ lastRunError: "missed the run window" })).toEqual({ text: "上次失败：错过了运行时间", failed: true });
  expect(say({ lastRunStatus: "skipped_running", lastRunError: "target is still running" })).toEqual({ text: "上次跳过：前一次还没跑完", failed: false });
  expect(say({ lastRunError: "Error: spawn ENOENT\n at x" })).toEqual({ text: "上次失败", failed: true });
});

test("minute cadence supports 5/10/15/30 min presets and rejects intervals under 5 minutes", () => {
  expect([...MINUTE_STEPS]).toEqual([5, 10, 15, 30]);
  const every5 = { ...DEFAULT_CADENCE, every: "minutes" as const, minutes: 5, days: EVERY_DAY };
  expect(cadenceCron(every5)).toBe("*/5 * * * *");
  expect(parseCadence("*/5 * * * *")).toMatchObject({ every: "minutes", minutes: 5, days: EVERY_DAY });
  expect(cadenceCron(parseCadence("*/15 * * * 1-5")!)).toBe("*/15 * * * 1-5");
  expect(describeCadence(parseCadence("*/10 * * * *")!)).toBe("每 10 分钟");
  expect(describeCadence(parseCadence("*/30 * * * 1-5")!)).toBe("工作日每 30 分钟");

  expect(parseCadence("* * * * *")).toBe(null);
  expect(parseCadence("*/1 * * * *")).toBe(null);
  expect(parseCadence("*/4 * * * *")).toBe(null);
  expect(nextRun({ ...DEFAULT_CADENCE, every: "minutes", minutes: 4, days: EVERY_DAY }, new Date(2026, 5, 1, 12, 0).getTime())).toBe(null);

  const now = new Date(2026, 5, 1, 12, 2).getTime();
  expect(nextRun(every5, now)).toBe(new Date(2026, 5, 1, 12, 5).getTime());
});
