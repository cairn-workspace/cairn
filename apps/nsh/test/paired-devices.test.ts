import { expect, test } from "nsh/test";
import { groupPairedDevices } from "../src/lib/paired-devices";

const DAY = 24 * 3600 * 1000;
const now = 100 * DAY;

test("every pairing of the same device is one row, with how many times it paired and when it was last seen", () => {
  const devices = [
    ...Array.from({ length: 12 }, (_, i) => ({ id: `mac-${i}`, name: "Cairn macOS", lastSeenAt: i === 11 ? now - DAY : null })),
    { id: "phone", name: "iPhone", lastSeenAt: now - 30 * DAY },
    { id: "this", name: "Mac mini", lastSeenAt: now - 60_000, current: true },
  ];
  const groups = groupPairedDevices(devices, now);
  expect(groups.map((g) => [g.name, g.pairings, g.current, g.activeRecently])).toEqual([
    ["Mac mini", 1, true, true],
    ["Cairn macOS", 12, false, true],
    ["iPhone", 1, false, false],
  ]);
  expect(groups[1]?.lastSeenAt).toBe(now - DAY);
});
