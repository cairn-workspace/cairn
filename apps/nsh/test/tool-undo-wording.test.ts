import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../src/api/types";
import { groupOarRecords } from "../src/lib/work-trace";

const steps = (tool: string, input: Record<string, unknown>) =>
  groupOarRecords(
    [
      {
        sessionId: "s1",
        runEpoch: 1,
        globalSeq: 1,
        oarSeq: 1,
        at: 1,
        kind: "tool",
        payload: { toolCallId: "c1", name: tool, input, status: "in_progress" },
      },
      {
        sessionId: "s1",
        runEpoch: 1,
        globalSeq: 2,
        oarSeq: 2,
        at: 2,
        kind: "tool",
        payload: { toolCallId: "c1", name: tool, status: "completed", output: "{}" },
      },
    ] satisfies OarStreamRecord[],
    false,
  ).flatMap((item) => (item.kind === "work" ? (item.steps ?? []) : []));

test("the work log says what a two-way tool did, also after its result arrives", () => {
  const titles = (tool: string, input: Record<string, unknown>) => steps(tool, input).map((step) => step.title);
  expect(titles("archive_tasks", { todoIds: ["a"] })).toEqual(["Archive Tasks"]);
  expect(titles("archive_tasks", { todoIds: ["a"], restore: true })).toEqual(["Restore Tasks"]);
  expect(titles("archive_project", { projectId: "p" })).toEqual(["Archive Project"]);
  expect(titles("archive_project", { projectId: "p", restore: true })).toEqual(["Restore Project"]);
  expect(titles("watch", { action: "create", kind: "webhook", note: "build" })).toEqual(["Watch"]);
  expect(titles("watch", { action: "cancel", watchId: "w1" })).toEqual(["Cancel Watch"]);
  expect(titles("unarchive_tasks", { todoIds: ["a"] })).toEqual(["Restore Tasks"]);
});
