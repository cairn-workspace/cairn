import { expect, test } from "nsh/test";
import { normalizeMarks, sanitizeMarks, withoutMarks } from "../../../packages/shared/src/protocol/reply-mark";
import type { CairnTodo } from "../src/api/types";
import { markerRuns } from "../src/features/conversation/ConversationFind";
import { readReply } from "../src/lib/message-attachments";
import { rowDetail, taskStanding, taskTone } from "../src/lib/task-standing";
import { groupTitle, toolTitle } from "../src/lib/trace-text";
import { describeTool, WORKSPACE_CHECKOUT_STEP_TITLE, type WorkStep } from "../src/lib/work-trace";
import { signOf } from "../src/ui/state-sign";

function todoOf(over: Partial<CairnTodo>): CairnTodo {
  return {
    id: "t-1",
    projectId: "p-1",
    title: "Watch test",
    spec: "",
    phase: "building",
    phaseAt: 1_766_900_000_000,
    seqNum: 1,
    orderIndex: 0,
    latestBuildId: "ws-1",
    lastRunAt: 1_766_900_000_000,
    hasChanges: false,
    hasPlan: false,
    sourceTodo: null,
    v: 1,
    sourceKind: null,
    sourceRef: null,
    output: "code",
    mode: "execute",
    section: "working",
    ...over,
  };
}

test("taskStanding, taskTone, rowDetail, and signOf reflect active watch states without spinning", () => {
  const dueAt = Date.now() + 10 * 60_000;
  const prWatch = todoOf({
    waitingOn: {
      on: "watch",
      retryAt: null,
      watch: { id: "w-1", kind: "pr", nextRunAt: null, prNumber: 9012, events: ["merged", "check_failed"] },
    },
  });
  expect(taskTone(prWatch)).toBe("done");
  expect(signOf(prWatch)).toEqual({ state: "still", tone: "muted" });
  expect(taskStanding(prWatch)).toContain("9012");
  expect(rowDetail(prWatch, "cairn")).toContain("9012");

  const prMergeWatch = todoOf({
    phase: "waiting_merge",
    section: "needs_input",
    waitingOn: {
      on: "watch",
      retryAt: null,
      watch: { id: "w-2", kind: "pr", nextRunAt: null, prNumber: 9012, events: ["merged"] },
    },
  });
  expect(taskStanding(prMergeWatch)).toContain("9012");
  expect(signOf(prMergeWatch)).toEqual({ state: "still", tone: "muted" });

  const timerWatch = todoOf({
    waitingOn: {
      on: "watch",
      retryAt: dueAt,
      watch: { id: "w-3", kind: "timer", nextRunAt: dueAt },
    },
  });
  expect(taskTone(timerWatch)).toBe("done");
  expect(signOf(timerWatch)).toEqual({ state: "still", tone: "muted" });
  expect(taskStanding(timerWatch)).toMatch(/定时检查|Scheduled check/);

  const recurringWatch = todoOf({
    waitingOn: {
      on: "watch",
      retryAt: dueAt,
      watch: { id: "w-4", kind: "recurring", nextRunAt: dueAt, cron: "*/5 * * * *" },
    },
  });
  expect(taskStanding(recurringWatch)).toMatch(/定时轮询|Polling/);

  const webhookWatch = todoOf({
    waitingOn: {
      on: "watch",
      retryAt: null,
      watch: { id: "w-5", kind: "webhook", nextRunAt: null },
    },
  });
  expect(taskStanding(webhookWatch)).toMatch(/等待回调|Waiting for webhook/);

  const scriptWatch = todoOf({
    waitingOn: {
      on: "watch",
      retryAt: dueAt,
      watch: { id: "w-6", kind: "script", nextRunAt: dueAt },
    },
  });
  expect(taskTone(scriptWatch)).toBe("done");
  expect(signOf(scriptWatch)).toEqual({ state: "still", tone: "muted" });
  expect(taskStanding(scriptWatch)).toMatch(/脚本监听|Watching script/);

  // Control: actively running task still spins.
  const activeRun = todoOf({});
  expect(taskTone(activeRun)).toBe("running");
  expect(signOf(activeRun)).toEqual({ state: "turning", tone: "muted" });
});

test("escaped, entity-encoded, and duplicate mark tags never leak raw markup", () => {
  const sentence = "要不要派单把“PR 监听加定时兜底 + 状态真实显示”从代码层做掉（并入前面查出的第 5 条根因）？ ";
  const escaped = `\\<mark>${sentence}\\</mark>`;
  const reply = readReply(escaped);
  expect(reply.parts.length).toBe(1);
  expect(reply.parts[0]?.kind === "text" && reply.parts[0].marked).toBe(true);
  if (reply.parts[0]?.kind === "text") {
    const runs = markerRuns(normalizeMarks(reply.parts[0].text));
    expect(runs).not.toBeNull();
    expect(runs?.some((r) => r.marked)).toBe(true);
    expect(runs?.map((r) => r.text).join("")).not.toContain("<mark");
  }

  expect(withoutMarks(`&lt;mark&gt;${sentence}&lt;/mark&gt;`)).toBe(sentence);
  expect(sanitizeMarks("残余 </mark> 和 <mark>未闭合")).toBe("残余  和 未闭合");

  // Second <mark> after a <Card> block is stripped instead of leaking raw markup.
  const withSecond = readReply(`<mark>先定这个</mark>\n\n<Card title="概览">内容</Card>\n\n<mark>再看那个</mark>`);
  const textParts = withSecond.parts.filter((p) => p.kind === "text");
  expect(textParts.length).toBe(2);
  expect(textParts[0]?.kind === "text" && textParts[0].marked).toBe(true);
  expect(textParts[1]?.kind === "text" && textParts[1].marked).toBeUndefined();
  expect(textParts[1]?.kind === "text" ? textParts[1].text : "").not.toContain("<mark");
});

test("toolTitle and groupTitle localize checkout step and harness built-in tools cleanly in zh and en", () => {
  expect(toolTitle({ title: WORKSPACE_CHECKOUT_STEP_TITLE }, "zh")).toBe("已创建工作目录");
  expect(toolTitle({ title: WORKSPACE_CHECKOUT_STEP_TITLE }, "en")).toBe("Working directory created");

  const toolStep = (key: string, name: string, input?: Record<string, unknown>): WorkStep => ({
    key,
    kind: "tool",
    detail: "",
    status: "done",
    ...describeTool(name, input),
  });

  const group1: WorkStep[] = [
    { key: "g1-checkout", kind: "tool", icon: "git-branch", title: WORKSPACE_CHECKOUT_STEP_TITLE, detail: "", status: "done" },
    toolStep("g1-r1", "run_command"),
    toolStep("g1-r2", "run_command"),
    toolStep("g1-r3", "run_command"),
    toolStep("g1-r4", "run_command"),
    toolStep("g1-f1", "read_file"),
    toolStep("g1-f2", "read_file"),
    toolStep("g1-f3", "read_file"),
    toolStep("g1-p", "exit_plan_mode"),
  ];
  const zh1 = groupTitle(group1, false, "zh");
  const en1 = groupTitle(group1, false, "en");
  expect(zh1).toContain("已创建工作目录");
  expect(zh1).toContain("运行 4 条命令");
  expect(zh1).toContain("读取 3 个文件");
  expect(zh1).toContain("更新计划");
  expect(zh1).not.toContain("Working dir created");
  expect(zh1).not.toContain("exit_plan_mode");
  expect(en1).not.toContain("exit_plan_mode");

  const group2: WorkStep[] = [
    toolStep("g2-u", "update_steps"),
    toolStep("g2-r", "run_command"),
    toolStep("g2-w", "watch", { action: "create" }),
    toolStep("g2-s", "schedule"),
  ];
  const zh2 = groupTitle(group2, false, "zh");
  const en2 = groupTitle(group2, false, "en");
  expect(zh2).toContain("更新进度");
  expect(zh2).toContain("运行 1 条命令");
  expect(zh2).toContain("创建监听");
  expect(zh2).toContain("设置定时");
  expect(zh2).not.toContain("update_steps");
  expect(zh2).not.toContain("schedule");
  expect(en2).not.toContain("update_steps");
  expect(en2).toContain("Update steps");
  expect(en2).toContain("set schedule");
});

test("unarchived done-phase todo with active watch stays in watch standing instead of Done", () => {
  const doneWithWatch = todoOf({
    phase: "done",
    section: "working",
    waitingOn: {
      on: "watch",
      retryAt: null,
      watch: { id: "w-9481", kind: "pr", nextRunAt: null, prNumber: 9481, events: ["merged", "check_failed"] },
    },
  });
  expect(taskStanding(doneWithWatch)).toContain("9481");
  expect(rowDetail(doneWithWatch, "cairn")).toContain("9481");
  expect(signOf(doneWithWatch)).toEqual({ state: "still", tone: "muted" });
  expect(taskTone(doneWithWatch)).toBe("done");

  const archivedWithWatch = todoOf({
    ...doneWithWatch,
    archivedAt: 1_766_900_100_000,
  });
  expect(taskStanding(archivedWithWatch)).toMatch(/Done|已完成/);
  expect(signOf(archivedWithWatch)).toEqual({ state: "check-circle", tone: "muted" });
});
