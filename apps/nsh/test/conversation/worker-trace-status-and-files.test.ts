import { expect, test } from "nsh/test";
import { extractChangedFiles } from "../../src/lib/turn-summary";
import { groupOarRecords } from "../../src/lib/work-trace";
import { turnFailureText } from "../../src/lib/format";
import { setLocale } from "../../src/i18n";
import type { OarStreamRecord } from "../../src/api/types";

const T0 = Date.parse("2026-12-31T07:25:00.000Z");

const rec = (
  runEpoch: number,
  globalSeq: number,
  offsetMs: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
  sessionId = "sess-1",
): OarStreamRecord => ({
  sessionId,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + offsetMs,
  kind,
  payload,
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("extracts real diff counts for multi-edit Edits arrays and avoids fake +1 on zero-diff edits", () => {
  const items = groupOarRecords([
    rec(1, 1, 0, "user", { control: "prompt", input: "Edit two files" }),
    rec(1, 2, 1000, "tool", {
      callId: "c1",
      tool: "edit_file",
      stage: "started",
      input: JSON.stringify({
        Path: "apps/nsh/src/a.ts",
        Edits: [
          { Target: "const x = 1;\nconst y = 2;", Replacement: "const x = 1;\nconst y = 3;\nconst z = 4;" },
          { Target: "export const ok = false;", Replacement: "export const ok = true;" },
        ],
      }),
    }),
    rec(1, 3, 1200, "tool", { callId: "c1", stage: "ended", result: "ok" }),
    rec(1, 4, 1500, "tool", {
      callId: "c2",
      tool: "edit_file",
      stage: "started",
      input: JSON.stringify({
        Path: "apps/nsh/src/b.ts",
        Edits: [{ Target: "same", Replacement: "same" }],
      }),
    }),
    rec(1, 5, 1600, "tool", { callId: "c2", stage: "ended", result: "ok" }),
    rec(1, 6, 2000, "assistant", { text: "Done." }),
    rec(1, 7, 2100, "lifecycle", { event: "turn_ended", outcome: "completed" }),
  ]);

  const work = items.find((i) => i.kind === "work");
  expect(work).toBeDefined();
  const files = extractChangedFiles(work!.steps ?? []);
  expect(files).toHaveLength(2);
  const fileA = files.find((f) => f.name === "a.ts");
  const fileB = files.find((f) => f.name === "b.ts");
  expect(fileA?.additions).toBe(3);
  expect(fileA?.deletions).toBe(2);
  expect(fileB?.additions).toBe(0);
  expect(fileB?.deletions).toBe(0);
  expect(fileB?.diffLines).toHaveLength(0);
});

test("prevents cross-epoch workspace_checkout ghost duration, suppresses replay and continuation prompts, strips quota leak, and folds quota error into account_switch", () => {
  const shipPrompt = "Land the owner-approved changes on branch `cairn/task-1` into base branch `main`.";
  const items = groupOarRecords([
    rec(3, 1, 0, "user", { clientMessageId: "ship-1", text: shipPrompt }),
    rec(3, 2, 1000, "tool", {
      type: "workspace_checkout",
      stage: "ended",
      result: "ok",
      output: { branch: "cairn/task-1", baseBranch: "main", cwd: "/tmp/wt", status: "ok" },
    }),
    rec(3, 3, 2000, "tool", { callId: "t1", tool: "run_command", stage: "started", input: { CommandLine: "echo hi" } }),
    rec(3, 4, 2200, "tool", { callId: "t1", stage: "ended", result: "ok", output: "hi" }),
    rec(3, 5, 600_000, "assistant", {
      text: "PR 已合入。\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
    }),
    rec(3, 6, 601_000, "error", {
      event: "turn_ended",
      outcome: "failed",
      failure: "quota",
      reason: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
      resetsAt: "2026-12-31T10:49:02.456Z",
    }),
    rec(3, 7, 602_000, "lifecycle", {
      event: "account_switch",
      state: "switched",
      vendor: "antigravity",
      fromAccountId: "acct-a",
      toAccountId: "acct-b",
      fromLabel: "a@example.com",
      toLabel: "b@example.com",
      automatic: true,
      summary: "Switched after quota limit",
    }),
    rec(4, 8, 604_000, "tool", {
      type: "workspace_checkout",
      stage: "ended",
      result: "ok",
      output: { branch: "cairn/task-1", baseBranch: "main", cwd: "/tmp/wt", status: "ok" },
    }),
    rec(4, 9, 606_000, "user", { control: "prompt", input: shipPrompt }),
    rec(4, 10, 607_000, "tool", { callId: "t2", tool: "run_command", stage: "started", input: { CommandLine: "git status" } }),
    rec(4, 11, 608_000, "tool", { callId: "t2", stage: "ended", result: "ok", output: "clean" }),
    rec(4, 12, 620_000, "assistant", { text: "Verified on main." }),
    rec(4, 13, 621_000, "lifecycle", { event: "turn_ended", outcome: "completed" }),
  ]);

  expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
  expect(items.some((i) => i.kind === "assistant" && i.text.includes("Individual quota reached"))).toBe(false);
  expect(items.some((i) => i.kind === "error")).toBe(false);
  expect(items.filter((i) => i.kind === "account_switch")).toHaveLength(1);
  const ghost = items.find(
    (i) => i.kind === "work" && i.steps?.length === 1 && i.steps[0]?.title === "Working dir created",
  );
  expect(ghost).toBeUndefined();
  const epoch4Work = items.find((i) => i.kind === "work" && i.key.startsWith("sess-1-4-"));
  expect((epoch4Work?.durationMs ?? 0) < 30_000).toBe(true);
});

test("keeps structured quota errorInfo when no account switch occurs and formats localized quota title with reset time", () => {
  setLocale("zh-CN");
  const items = groupOarRecords([
    rec(1, 1, 0, "user", { control: "prompt", input: "Run check" }),
    rec(1, 2, 1000, "error", {
      event: "turn_ended",
      outcome: "failed",
      failure: "quota",
      reason: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.\n",
      resetsAt: "2026-12-31T10:49:02.456Z",
    }),
  ]);
  const err = items.find((i) => i.kind === "error");
  expect(err?.errorInfo?.failure).toBe("quota");
  expect(err?.errorInfo?.resetsAt).toBe("2026-12-31T10:49:02.456Z");
  const copy = turnFailureText(
    { message: err!.errorInfo!.rawMessage, failureCode: err!.errorInfo!.failure, provider: "antigravity" },
    { role: "worker", resetsAt: err!.errorInfo!.resetsAt },
  );
  expect(copy.kind).toBe("quota");
  expect(copy.title).toContain("Antigravity");
  expect(copy.title).toContain("额度用完了");
});

test("deterministic randomized interleaving keeps checkout durations bounded and hides system continuations", () => {
  const rng = mulberry32(42);
  for (let trial = 0; trial < 20; trial++) {
    const records: OarStreamRecord[] = [];
    let seq = 1;
    let at = 0;
    const epochs = 2 + Math.floor(rng() * 3);
    for (let ep = 1; ep <= epochs; ep++) {
      at += 60_000 + Math.floor(rng() * 600_000);
      records.push(
        rec(ep, seq++, at, "tool", {
          type: "workspace_checkout",
          stage: "ended",
          result: "ok",
          output: { branch: "cairn/task-rand", baseBranch: "main", cwd: "/tmp/wt", status: "ok" },
        }),
      );
      if (ep === 1) {
        records.push(rec(ep, seq++, at + 500, "user", { control: "prompt", input: "Task prompt" }));
      } else if (rng() > 0.4) {
        records.push(
          rec(ep, seq++, at + 500, "user", {
            control: "prompt",
            input: "You are resuming an existing task in this exact workspace. Continue.",
          }),
        );
      } else {
        records.push(
          rec(ep, seq++, at + 500, "user", {
            control: "prompt",
            origin: { kind: "automation", source: "quota-switched" },
            input: "Continue on the newly selected account.",
          }),
        );
      }
      at += 2000;
      const steps = 1 + Math.floor(rng() * 3);
      for (let s = 0; s < steps; s++) {
        const cid = `c-${ep}-${s}`;
        records.push(
          rec(ep, seq++, at + s * 500, "tool", {
            callId: cid,
            tool: "run_command",
            stage: "started",
            input: { CommandLine: "echo ok" },
          }),
        );
        records.push(rec(ep, seq++, at + s * 500 + 200, "tool", { callId: cid, stage: "ended", result: "ok" }));
      }
      at += 4000;
      if (rng() > 0.5) {
        records.push(
          rec(ep, seq++, at, "lifecycle", {
            event: "compaction",
            trigger: "context_threshold",
            summary: "Compacted turn",
          }),
        );
      }
      records.push(rec(ep, seq++, at + 100, "assistant", { text: `Done ${ep}` }));
      records.push(rec(ep, seq++, at + 200, "lifecycle", { event: "turn_ended", outcome: "completed" }));
    }
    const items = groupOarRecords(records, false);
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    for (const item of items) {
      if (item.kind === "work") {
        expect((item.durationMs ?? 0) < 60_000).toBe(true);
      }
    }
  }
});

test("keeps elapsed duration instead of marking work failed when a turn ends with quota limit, while still marking runtime errors failed", () => {
  const items = groupOarRecords([
    rec(1, 1, 0, "user", { control: "prompt", input: "Run check" }),
    rec(1, 2, 1000, "tool", {
      callId: "q1",
      tool: "run_command",
      stage: "started",
      input: { CommandLine: "git status" },
    }),
    rec(1, 3, 2000, "tool", { callId: "q1", stage: "ended", result: "ok", output: "clean" }),
    rec(1, 4, 5000, "error", {
      event: "turn_ended",
      outcome: "failed",
      failure: "quota",
      reason: "Individual quota reached. Resets in 2h48m19s.",
    }),
    rec(2, 5, 10_000, "user", { control: "prompt", input: "Run broken step" }),
    rec(2, 6, 11_000, "tool", {
      callId: "r1",
      tool: "run_command",
      stage: "started",
      input: { CommandLine: "false" },
    }),
    rec(2, 7, 12_000, "tool", { callId: "r1", stage: "ended", result: "ok" }),
    rec(2, 8, 13_000, "error", {
      event: "turn_ended",
      outcome: "failed",
      failure: "runtime_error",
      reason: "Process crashed unexpectedly",
    }),
  ]);
  const works = items.filter((i) => i.kind === "work");
  expect(works).toHaveLength(2);
  expect(works[0]?.state).toBeUndefined();
  expect(works[0]?.durationMs).toBe(5000);
  expect(works[1]?.state).toBe("failed");
});
