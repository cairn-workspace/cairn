import { describe, expect, test } from "nsh/test";
import {
  AUTOMATION_RUN_LIMIT_PRESETS,
  buildWhereTargets,
  filterWhereTargets,
  formatRunLimit,
  modelChoiceKey,
  parseModelChoiceKey,
  whereTargetSummaryKey,
} from "../src/lib/automation-form";

describe("automation-form helpers (#7536)", () => {
  const projects = [
    { id: "p1", name: "Cairn", archivedAt: null },
    { id: "p2", name: "Archived Proj", archivedAt: 1700000000000 },
    { id: "p3", name: "Infra", archivedAt: null },
  ];
  const todos = [
    { id: "t1", projectId: "p1", title: "Fix login bug", archivedAt: null },
    { id: "t2", projectId: "p1", title: "Old archived task", archivedAt: 1700000000000 },
    { id: "t3", projectId: "p3", title: "Rotate certs", archivedAt: null },
    { id: "t4", projectId: "p2", title: "Task in archived project", archivedAt: null },
  ];

  test("buildWhereTargets lists Coordinator, active projects, and active tasks only", () => {
    const targets = buildWhereTargets(projects, todos);
    expect(targets.map((x) => `${x.kind}:${x.kind === "coordinator" ? "coord" : x.kind === "project" ? x.projectId : x.todoId}`)).toEqual([
      "coordinator:coord",
      "project:p1",
      "project:p3",
      "todo:t1",
      "todo:t3",
    ]);
  });

  test("filterWhereTargets matches case-insensitively across coordinator, projects, and tasks", () => {
    const targets = buildWhereTargets(projects, todos);
    expect(filterWhereTargets(targets, "")).toHaveLength(5);
    expect(filterWhereTargets(targets, "   ")).toHaveLength(5);
    expect(filterWhereTargets(targets, "login").map((x) => x.kind)).toEqual(["todo"]);
    expect(filterWhereTargets(targets, "INFRA")).toHaveLength(2);
    expect(filterWhereTargets(targets, "coord").map((x) => x.kind)).toEqual(["coordinator"]);
    expect(filterWhereTargets(targets, "nonexistent-xyz")).toEqual([]);
  });

  test("whereTargetSummaryKey returns task, project, and coordinator note keys", () => {
    expect(whereTargetSummaryKey({ kind: "todo", todoId: "t1", projectId: "p1", title: "Fix", projectName: "Cairn" })).toBe(
      "automations.whereNoteTask",
    );
    expect(whereTargetSummaryKey({ kind: "project", projectId: "p1", name: "Cairn" })).toBe(
      "automations.whereNoteProject",
    );
    expect(whereTargetSummaryKey({ kind: "coordinator" })).toBe("automations.whereNoteCoordinator");
  });

  test("formatRunLimit handles null, presets, and custom durations", () => {
    expect(AUTOMATION_RUN_LIMIT_PRESETS).toContain(15 * 60_000);
    expect(formatRunLimit(null)).toBeNull();
    expect(formatRunLimit(5 * 60_000)).toBe("5 min");
    expect(formatRunLimit(60 * 60_000)).toBe("1 hr");
    expect(formatRunLimit(120 * 60_000)).toBe("2 hr");
    expect(formatRunLimit(90 * 60_000)).toBe("90 min");
    expect(formatRunLimit(45_000)).toBe("45s");
  });

  test("modelChoiceKey and parseModelChoiceKey round-trip cleanly", () => {
    expect(modelChoiceKey(null)).toBe("");
    expect(parseModelChoiceKey("")).toBeNull();
    const key = modelChoiceKey({ provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "medium" });
    expect(parseModelChoiceKey(key)).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      thinkingLevel: "medium",
    });
    const noThink = modelChoiceKey({ provider: "openai", modelId: "gpt-5.4", thinkingLevel: null });
    expect(parseModelChoiceKey(noThink)).toEqual({
      provider: "openai",
      modelId: "gpt-5.4",
      thinkingLevel: null,
    });
  });
});
