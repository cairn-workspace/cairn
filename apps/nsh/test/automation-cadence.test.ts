import { expect, test } from "nsh/test";
import { AUTOMATION_TEMPLATES } from "../src/data/automation-templates";
import {
  automationTitle,
  cadenceCron,
  DEFAULT_CADENCE,
  describeCadence,
  describeSchedule,
  parseCadence,
} from "../src/lib/automation-cadence";
import { LUCIDE_ICONS } from "../src/ui/lucide-registry";

test("a cadence survives the trip through cron", () => {
  for (const t of AUTOMATION_TEMPLATES) {
    expect(cadenceCron(parseCadence(cadenceCron(t.cadence))!)).toBe(cadenceCron(t.cadence));
    expect(LUCIDE_ICONS[t.icon] === undefined).toBe(false);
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
  expect(describeSchedule({ kind: "daily", at: Date.UTC(2026, 0, 1, 1, 5), tz: "UTC" })).toBe("每天 01:05");
  expect(describeSchedule({ kind: "webhook" })).toBe("收到 Webhook 时");
  expect(automationTitle("\n# 写站会\n内容")).toBe("写站会");
});
