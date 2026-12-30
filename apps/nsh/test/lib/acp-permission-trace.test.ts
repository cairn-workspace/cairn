import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../../src/api/types";
import { groupOarRecords } from "../../src/lib/work-trace";

const rec = (
  seq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
  at = 1_700_000_000_000 + seq * 1000,
): OarStreamRecord => ({
  sessionId: "sess-acp-1",
  runEpoch: 1,
  oarSeq: seq,
  globalSeq: seq,
  kind,
  payload,
  at,
});

test("answered ACP request_permission (allow_once) does not leak a raw JSON approval card outside work", () => {
  const items = groupOarRecords([
    rec(1, "user", { text: "check scaling" }),
    rec(2, "tool", { callId: "t1", name: "Bash", status: "running", input: { command: "git status" } }),
    rec(3, "approval", {
      source: "acp",
      event: "request_permission",
      agentId: "doubao",
      runtimeSessionId: "rt-1",
      toolCallId: "t1",
      title: "Bash",
      toolKind: "execute",
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      policy: "allow_once",
      outcome: { outcome: "selected", optionId: "allow_once", kind: "allow_once" },
      answered: true,
    }),
    rec(4, "tool", { callId: "t1", name: "Bash", status: "done", output: "clean" }),
  ]);

  expect(items.filter((i) => i.kind === "approval")).toHaveLength(0);
  expect(JSON.stringify(items)).not.toContain("request_permission");
  expect(items.filter((i) => i.kind === "work")).toHaveLength(1);
});

test("safety-blocked ACP request_permission folds into the work block without raw JSON", () => {
  const items = groupOarRecords([
    rec(1, "user", { text: "rm everything" }),
    rec(2, "tool", { callId: "t1", name: "Bash", status: "running", input: { command: "rm -rf /" } }),
    rec(3, "approval", {
      source: "acp",
      event: "request_permission",
      agentId: "doubao",
      runtimeSessionId: "rt-1",
      toolCallId: "t1",
      title: "Bash",
      toolKind: "execute",
      safetyBlocked: true,
      safetyReason: "Blocked destructive command",
      outcome: { outcome: "cancelled", reason: "Blocked destructive command" },
      answered: true,
    }),
  ]);

  expect(items.filter((i) => i.kind === "approval")).toHaveLength(0);
  const work = items.find((i) => i.kind === "work");
  expect(work).toBeDefined();
  expect(work?.steps?.some((s) => s.status === "error" && s.detail === "Blocked destructive command")).toBe(true);
  expect(JSON.stringify(items)).not.toContain("request_permission");
});
