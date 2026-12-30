import { expect, test } from "nsh/test";
import type { CairnBootstrap, CairnTodo } from "../src/api/types";
import {
  bootstrapCacheFingerprint,
  persistBootstrapCache,
  resetBootstrapCachePersistence,
} from "../src/store/app-store/offline-cache";

function makeBootstrap(todos: CairnTodo[], extra: Partial<CairnBootstrap> = {}): CairnBootstrap {
  return {
    teamId: "team-perf",
    user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "en" },
    projects: [{ id: "p1", name: "Alpha" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos,
    machines: [],
    topModels: { models: [], updatedAt: 100 },
    routingSettings: { rules: [], ruleIssues: [] },
    modelSources: { sources: [] },
    providers: { providers: [] },
    ...extra,
  };
}

test("persistBootstrapCache fingerprints away volatile fields, coalesces status churn, and flushes structural changes immediately", async () => {
  const key = "unit-coalesce-host";
  resetBootstrapCachePersistence(key);
  const writtenSnapshots: { phase: string; projectCount: number }[] = [];
  let clock = 10_000;
  const writer = async (_k: string, data: CairnBootstrap) => {
    writtenSnapshots.push({
      phase: data.todos[0]?.phase ?? "",
      projectCount: data.projects.length,
    });
  };

  try {
    const todoA1: CairnTodo & { lastProgressAt: number } = { id: "t1", title: "Task 1", projectId: "p1", phase: "planning", lastProgressAt: 100 };
    const todoA2: CairnTodo & { lastProgressAt: number } = { id: "t1", title: "Task 1", projectId: "p1", phase: "planning", lastProgressAt: 200 };
    const snapA1 = makeBootstrap([todoA1]);
    const snapA2 = makeBootstrap(
      [todoA2],
      {
        topModels: { models: [], updatedAt: 999 },
      } as Partial<CairnBootstrap>,
    );
    expect(bootstrapCacheFingerprint(snapA1)).toBe(bootstrapCacheFingerprint(snapA2));

    // Immediate write persists once.
    await persistBootstrapCache(key, snapA1, {
      immediate: true,
      now: () => clock,
      writer,
      minIntervalMs: 40,
    });
    expect(writtenSnapshots).toEqual([{ phase: "planning", projectCount: 1 }]);

    // Volatile-only change is skipped completely.
    clock += 100;
    await persistBootstrapCache(key, snapA2, { now: () => clock, writer, minIntervalMs: 40 });
    expect(writtenSnapshots).toEqual([{ phase: "planning", projectCount: 1 }]);

    // Rapid non-structural status churn within minIntervalMs coalesces into one trailing write.
    const snapB = makeBootstrap([
      { id: "t1", title: "Task 1", projectId: "p1", phase: "building" } as CairnTodo,
    ]);
    const snapC = makeBootstrap([
      { id: "t1", title: "Task 1", projectId: "p1", phase: "verifying" } as CairnTodo,
    ]);
    const snapD = makeBootstrap([
      { id: "t1", title: "Task 1", projectId: "p1", phase: "waiting_merge" } as CairnTodo,
    ]);
    clock = 10_005;
    await persistBootstrapCache(key, snapB, { now: () => clock, writer, minIntervalMs: 40 });
    clock = 10_010;
    await persistBootstrapCache(key, snapC, { now: () => clock, writer, minIntervalMs: 40 });
    clock = 10_015;
    await persistBootstrapCache(key, snapD, { now: () => clock, writer, minIntervalMs: 40 });
    expect(writtenSnapshots).toEqual([{ phase: "planning", projectCount: 1 }]);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(writtenSnapshots).toEqual([
      { phase: "planning", projectCount: 1 },
      { phase: "waiting_merge", projectCount: 1 },
    ]);

    // Structural change (e.g., creating a project) flushes immediately even inside minIntervalMs so offline reload never loses it.
    const snapWithNewProject = makeBootstrap(
      [{ id: "t1", title: "Task 1", projectId: "p1", phase: "waiting_merge" } as CairnTodo],
      {
        projects: [
          { id: "p1", name: "Alpha" },
          { id: "p2", name: "付款页" },
        ],
      } as Partial<CairnBootstrap>,
    );
    clock += 5;
    await persistBootstrapCache(key, snapWithNewProject, {
      now: () => clock,
      writer,
      minIntervalMs: 60_000,
    });
    expect(writtenSnapshots).toEqual([
      { phase: "planning", projectCount: 1 },
      { phase: "waiting_merge", projectCount: 1 },
      { phase: "waiting_merge", projectCount: 2 },
    ]);
  } finally {
    resetBootstrapCachePersistence(key);
  }
});
