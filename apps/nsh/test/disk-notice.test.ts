import { expect, test } from "nsh/test";
import type { CairnMachine } from "../src/api/types";
import { diskNotice } from "../src/lib/disk-notice";

const GB = 1024;
const machine = (id: string, freeGb: number, totalGb: number, online = true): CairnMachine => ({
  id,
  name: id,
  online,
  capabilities: { workspaceDisk: { freeMb: freeGb * GB, location: { totalMb: totalGb * GB } } },
});

test("a disk is low at 90% used with under 50 GB left, urgent under 10 GB, and says when tasks stop", () => {
  expect(diskNotice([machine("roomy", 60, 1000)])).toBe(null);
  expect(diskNotice([machine("small", 20, 100)])).toBe(null);
  expect(diskNotice([machine("low", 21, 228)])).toMatchObject({ level: "low", usedPercent: 91, title: "磁盘还剩 21\u00a0GB" });
  expect(diskNotice([machine("urgent", 9, 228)])).toMatchObject({ level: "critical", title: "磁盘还剩 9\u00a0GB" });
  expect(diskNotice([machine("full", 4, 20)])).toMatchObject({ level: "critical", title: "磁盘只剩 4\u00a0GB，新任务会停" });
});

test("the fullest online machine is the one shown, and one without a reading never is", () => {
  expect(diskNotice([machine("low", 21, 228), machine("full", 4, 228), machine("off", 1, 228, false), { id: "old", online: true }])?.machine.id).toBe("full");
  expect(diskNotice([])).toBe(null);
});
