import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import { formatPreparingElapsed, preparingLabel, taskStanding } from "../src/lib/task-standing";

const makeTodo = (over: Partial<CairnTodo> = {}): CairnTodo => ({
  id: "t1",
  title: "Fix build",
  projectId: "p1",
  section: "working",
  phase: "building",
  execution: { runtime: "claude" },
  ...over,
});

test("maps every runner preparing step to Chinese label and falls back when absent", () => {
  expect(preparingLabel({ step: "fetching", since: 1000 })).toBe("正在拉取代码");
  expect(preparingLabel({ step: "worktree", since: 1000 })).toBe("正在准备工作区");
  expect(preparingLabel({ step: "dependencies", since: 1000 })).toBe("正在安装依赖");
  expect(preparingLabel({ step: "starting-agent", since: 1000 })).toBe("正在启动代理");
  expect(preparingLabel(null)).toBe("");
  expect(preparingLabel(undefined)).toBe("");
  expect(preparingLabel({ step: "unknown" as never, since: 1000 })).toBe("");
});

test("formats elapsed time from preparing since timestamp", () => {
  const now = 1_000_000;
  expect(formatPreparingElapsed(undefined, now)).toBe("");
  expect(formatPreparingElapsed(null, now)).toBe("");
  expect(formatPreparingElapsed(Number.NaN, now)).toBe("");
  expect(formatPreparingElapsed(now + 5_000, now)).toBe("");
  expect(formatPreparingElapsed(now - 500, now)).toBe("");
  expect(formatPreparingElapsed(now - 15_000, now)).toBe("15\u00a0秒");
  expect(formatPreparingElapsed(now - 60_000, now)).toBe("1\u00a0分钟");
  expect(formatPreparingElapsed(now - 65_000, now)).toBe("1\u00a0分 5\u00a0秒");
});

test("taskStanding reports active preparing step and falls back when null or superseded", () => {
  const steps = [
    ["fetching", "正在拉取代码"],
    ["worktree", "正在准备工作区"],
    ["dependencies", "正在安装依赖"],
    ["starting-agent", "正在启动代理"],
  ] as const;

  for (const [step, label] of steps) {
    expect(
      taskStanding(makeTodo({ execution: { runtime: "claude", preparing: { step, since: Date.now() - 10_000 } } })),
    ).toBe(label);
    expect(
      taskStanding(
        makeTodo({ phase: "queued", execution: { runtime: "claude", preparing: { step, since: Date.now() - 10_000 } } }),
      ),
    ).toBe(label);
  }

  expect(taskStanding(makeTodo({ execution: { runtime: "claude", preparing: null } }))).toBe("运行中");
  expect(taskStanding(makeTodo({ execution: { runtime: "claude" } }))).toBe("运行中");
  expect(
    taskStanding(
      makeTodo({
        phase: "done",
        execution: { runtime: "claude", preparing: { step: "dependencies", since: Date.now() - 10_000 } },
      }),
    ),
  ).toBe("已完成");
  expect(
    taskStanding(
      makeTodo({
        waitingOn: { on: "machine", retryAt: null },
        execution: { runtime: "claude", preparing: { step: "dependencies", since: Date.now() - 10_000 } },
      }),
    ),
  ).toBe("等待执行机上线");
  expect(
    taskStanding(
      makeTodo({
        section: "needs_input",
        execution: { runtime: "claude", preparing: { step: "dependencies", since: Date.now() - 10_000 } },
      }),
    ),
  ).toBe("待回答");
});
