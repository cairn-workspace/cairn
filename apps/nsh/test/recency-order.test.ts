import { expect, test } from "nsh/test";
import {
  compareTodoRecencyDesc,
  parseRecencyTimestampMs,
  sortArchivedTodosDesc,
  sortByTimestampDesc,
  sortTodosByRecencyDesc,
  sortTodosForQueue,
  todoRecencyMs,
} from "../src/lib/recency-order";

test("parseRecencyTimestampMs handles epoch numbers, ISO strings, numeric strings, Date, and invalid values", () => {
  const iso = "2026-12-28T02:00:00.000Z";
  const ms = Date.parse(iso);
  expect(parseRecencyTimestampMs(ms)).toBe(ms);
  expect(parseRecencyTimestampMs(String(ms))).toBe(ms);
  expect(parseRecencyTimestampMs(iso)).toBe(ms);
  expect(parseRecencyTimestampMs(new Date(ms))).toBe(ms);
  expect(parseRecencyTimestampMs(null)).toBe(0);
  expect(parseRecencyTimestampMs(undefined)).toBe(0);
  expect(parseRecencyTimestampMs(Number.NaN)).toBe(0);
  expect(parseRecencyTimestampMs("not-a-date")).toBe(0);
});

test("sortTodosByRecencyDesc puts 7h-ago before 2d-ago and falls back to phaseAt, archivedAt, seqNum desc, id", () => {
  const now = Date.parse("2026-12-28T10:00:00.000Z");
  const sevenHoursAgo = now - 7 * 3_600_000;
  const twoDaysAgo = now - 48 * 3_600_000;
  const oneHourAgo = now - 1 * 3_600_000;

  const items = [
    { id: "old-run", lastRunAt: twoDaysAgo, seqNum: 1 },
    { id: "recent-run", lastRunAt: sevenHoursAgo, seqNum: 2 },
    { id: "phase-fallback", phaseAt: oneHourAgo, seqNum: 3 },
    { id: "seq-tie-low", lastRunAt: sevenHoursAgo, seqNum: 10 },
    { id: "seq-tie-high", lastRunAt: sevenHoursAgo, seqNum: 20 },
    { id: "id-b", lastRunAt: null, phaseAt: null, seqNum: 5 },
    { id: "id-a", lastRunAt: null, phaseAt: null, seqNum: 5 },
  ];

  expect(todoRecencyMs(items[2])).toBe(oneHourAgo);
  expect(compareTodoRecencyDesc(items[1], items[0])).toBeLessThan(0);

  const sorted = sortTodosByRecencyDesc(items);
  expect(sorted.map((item) => item.id)).toEqual([
    "phase-fallback",
    "seq-tie-high",
    "seq-tie-low",
    "recent-run",
    "old-run",
    "id-a",
    "id-b",
  ]);
  // Verify input array is not mutated.
  expect(items.map((item) => item.id)[0]).toBe("old-run");
});

test("sortArchivedTodosDesc prefers archivedAt desc before falling back to todo recency", () => {
  const now = Date.parse("2026-12-28T10:00:00.000Z");
  const sorted = sortArchivedTodosDesc([
    { id: "arch-old", lastRunAt: now - 1_000, archivedAt: now - 48 * 3_600_000, seqNum: 10 },
    { id: "arch-new", lastRunAt: now - 72 * 3_600_000, archivedAt: now - 2 * 3_600_000, seqNum: 1 },
  ]);
  expect(sorted.map((item) => item.id)).toEqual(["arch-new", "arch-old"]);
});

test("sortTodosForQueue preserves ascending orderIndex then seqNum for up_next queues", () => {
  const sorted = sortTodosForQueue([
    { id: "c", orderIndex: 2, seqNum: 1 },
    { id: "b", orderIndex: 1, seqNum: 9 },
    { id: "a", orderIndex: 1, seqNum: 3 },
  ]);
  expect(sorted.map((item) => item.id)).toEqual(["a", "b", "c"]);
});

test("sortByTimestampDesc orders arbitrary records newest-first with deterministic id tie-breaker", () => {
  const now = Date.parse("2026-12-28T10:00:00.000Z");
  const sorted = sortByTimestampDesc(
    [
      { id: "m-old", updatedAt: now - 50_000 },
      { id: "m-tie-b", updatedAt: now - 10_000 },
      { id: "m-tie-a", updatedAt: now - 10_000 },
      { id: "m-none", updatedAt: null },
    ],
    (m) => m.updatedAt,
    (m) => m.id,
  );
  expect(sorted.map((m) => m.id)).toEqual(["m-tie-a", "m-tie-b", "m-old", "m-none"]);
});
