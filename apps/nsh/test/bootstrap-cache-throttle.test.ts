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
  } as unknown as CairnBootstrap;
}

test("persistBootstrapCache fingerprints away volatile fields and coalesces rapid quiet writes", async () => {
  const key = "unit-coalesce-host";
  resetBootstrapCachePersistence(key);
  const writtenTitles: string[] = [];
  let clock = 10_000;
  const writer = async (_k: string, data: CairnBootstrap) => {
    writtenTitles.push(data.todos[0]?.title ?? "");
  };

  try {
    const snapA1 = makeBootstrap([
      { id: "t1", title: "v1", projectId: "p1", lastProgressAt: 100 } as unknown as CairnTodo,
    ]);
    const snapA2 = makeBootstrap(
      [{ id: "t1", title: "v1", projectId: "p1", lastProgressAt: 200 } as unknown as CairnTodo],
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
    expect(writtenTitles).toEqual(["v1"]);

    // Volatile-only change is skipped completely.
    clock += 100;
    await persistBootstrapCache(key, snapA2, { now: () => clock, writer, minIntervalMs: 40 });
    expect(writtenTitles).toEqual(["v1"]);

    // Rapid meaningful changes within minIntervalMs coalesce into one trailing write with the latest snapshot.
    const snapB = makeBootstrap([{ id: "t1", title: "v2", projectId: "p1" } as CairnTodo]);
    const snapC = makeBootstrap([{ id: "t1", title: "v3", projectId: "p1" } as CairnTodo]);
    const snapD = makeBootstrap([{ id: "t1", title: "v4", projectId: "p1" } as CairnTodo]);
    clock = 10_005;
    await persistBootstrapCache(key, snapB, { now: () => clock, writer, minIntervalMs: 40 });
    clock = 10_010;
    await persistBootstrapCache(key, snapC, { now: () => clock, writer, minIntervalMs: 40 });
    clock = 10_015;
    await persistBootstrapCache(key, snapD, { now: () => clock, writer, minIntervalMs: 40 });
    expect(writtenTitles).toEqual(["v1"]);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(writtenTitles).toEqual(["v1", "v4"]);
  } finally {
    resetBootstrapCachePersistence(key);
  }
});
