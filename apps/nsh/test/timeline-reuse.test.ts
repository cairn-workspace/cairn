import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../src/api/types";
import { createTimelineReuse } from "../src/lib/timeline-reuse";
import { groupOarRecords, type TraceItem } from "../src/lib/work-trace";

const at = 1_798_700_000_000;
let seq = 0;
const rec = (kind: OarStreamRecord["kind"], payload: Record<string, unknown>): OarStreamRecord => {
  seq += 1;
  return { v: 1, sessionId: "s1", runEpoch: 1, globalSeq: seq, oarSeq: seq, at: at + seq * 1000, kind, payload } as OarStreamRecord;
};
const call = (id: number): OarStreamRecord[] => [
  rec("tool", { stage: "started", callId: `c${id}`, name: "Bash", input: { command: `echo ${id}` } }),
  rec("tool", { stage: "ended", callId: `c${id}`, name: "Bash", result: "ok", output: `out ${id}` }),
];

test("a new record keeps the object of every step and row it does not change", () => {
  seq = 0;
  const reuse = createTimelineReuse<TraceItem>();
  const records = [rec("user", { text: "go" }), ...Array.from({ length: 40 }, (_, i) => call(i)).flat()];
  const before = reuse(groupOarRecords(records, true));
  const fresh = groupOarRecords([...records, ...call(40)], true);
  const after = reuse(fresh);

  expect(after).toEqual(fresh);
  expect(after[0]).toBe(before[0]);
  const was = before.at(-1)!.steps!;
  const now = after.at(-1)!.steps!;
  expect(now).toHaveLength(was.length + 1);
  expect(was.every((step, i) => step === now[i])).toBe(true);
  expect(after.at(-1)).not.toBe(before.at(-1));
});

test("a changed step gets a new object and the same content returns the same list", () => {
  seq = 0;
  const reuse = createTimelineReuse<TraceItem>();
  const [started, ended] = call(1);
  const records = [rec("user", { text: "go" }), ...call(0), started!];
  const before = reuse(groupOarRecords(records, true));
  expect(reuse(groupOarRecords(records, true))).toBe(before);

  const after = reuse(groupOarRecords([...records, ended!], true));
  const was = before.at(-1)!.steps!;
  const now = after.at(-1)!.steps!;
  expect(now[0]).toBe(was[0]);
  expect(now[1]).not.toBe(was[1]);
  expect(now[1]!.status).toBe("done");
});

test("rows follow their key when older records leave the front of the list", () => {
  seq = 0;
  const reuse = createTimelineReuse<TraceItem>();
  const records = [rec("user", { text: "one" }), rec("user", { text: "two" }), rec("user", { text: "three" })];
  const before = reuse(groupOarRecords(records));
  const after = reuse(groupOarRecords(records.slice(1)));
  expect(after).toHaveLength(2);
  expect(after[0]).toBe(before[1]);
  expect(after[1]).toBe(before[2]);
});
