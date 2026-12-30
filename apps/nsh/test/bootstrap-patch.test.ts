import { expect, test } from "nsh/test";
import type { CairnBootstrap } from "../src/api/types";
import { applyTeamEventPatch, createTeamSeqTracker } from "../src/lib/bootstrap-patch";

function baseBootstrap(): CairnBootstrap {
  return {
    teamId: "team-1",
    projects: [{ id: "p1", name: "cairn" }],
    todos: [
      { id: "t1", title: "Initial", projectId: "p1", phase: "queued", section: "up_next", v: 1, spec: "keep-spec" },
    ],
    archivedTodos: [],
    machines: [{ id: "m1", name: "macmini", online: true }],
    chiefThreads: [],
    notifications: { unreadThreadIds: ["c1"] },
  };
}

test("50 consecutive incremental team events apply in-place with 0 bootstrap refreshes", () => {
  const tracker = createTeamSeqTracker();
  expect(tracker.onHello(10)).toEqual({ shouldResync: false });

  let boot: CairnBootstrap | null = baseBootstrap();
  let bootstrapRefreshes = 0;
  for (let i = 1; i <= 50; i += 1) {
    const seq = 10 + i;
    const status = tracker.observe(seq);
    expect(status).toBe("ok");
    const ev =
      i % 4 === 0
        ? { type: "session.updated", teamSeq: seq }
        : i % 4 === 1
          ? {
              type: "todo",
              v: i + 1,
              teamSeq: seq,
              doc: { id: "t1", title: `Step ${i}`, projectId: "p1", phase: "building", section: "working", v: i + 1 },
            }
          : i % 4 === 2
            ? { type: "machine_presence", machineId: "m1", online: i % 8 !== 2, offlineReason: null, teamSeq: seq }
            : { type: "notification", notification: { id: `n${i}`, entityId: "c2", readAt: null }, teamSeq: seq };
    const res = applyTeamEventPatch(boot, ev);
    if (!res.handled) bootstrapRefreshes += 1;
    if (res.changed && res.next) boot = res.next;
  }

  expect(bootstrapRefreshes).toBe(0);
  expect(boot?.todos[0]?.title).toBe("Step 49");
  expect(boot?.todos[0]?.spec).toBe("keep-spec");
  expect((boot?.notifications as { unreadThreadIds: string[] }).unreadThreadIds).toEqual(["c1", "c2"]);
});

test("forced sequence gap and reconnect trigger automatic bootstrap resync, stale seq is ignored", () => {
  const tracker = createTeamSeqTracker();
  expect(tracker.onHello(5)).toEqual({ shouldResync: false });
  expect(tracker.observe(6)).toBe("ok");
  expect(tracker.observe(6)).toBe("stale");
  expect(tracker.observe(4)).toBe("stale");
  expect(tracker.observe(9)).toBe("gap");
  expect(tracker.observe(10)).toBe("ok");
  expect(tracker.onHello(25)).toEqual({ shouldResync: true });
  expect(tracker.observe(26)).toBe("ok");
});

test("todo archive, delete, unread clear, and unknown/project events route properly", () => {
  let boot = baseBootstrap();
  const archived = applyTeamEventPatch(boot, {
    type: "todo",
    v: 2,
    doc: { id: "t1", title: "Initial", projectId: "p1", archivedAt: 1700000000, v: 2 },
  });
  expect(archived.handled).toBe(true);
  expect(archived.next?.todos.length).toBe(0);
  expect(archived.next?.archivedTodos?.map((t) => t.id)).toEqual(["t1"]);
  boot = archived.next!;

  const deleted = applyTeamEventPatch(boot, { type: "todo.deleted", todoId: "t1" });
  expect(deleted.handled).toBe(true);
  expect(deleted.next?.archivedTodos?.length).toBe(0);
  boot = deleted.next!;

  const readNotif = applyTeamEventPatch(boot, {
    type: "notification",
    notification: { id: "n1", entityId: "c1", readAt: 1700000001 },
  });
  expect(readNotif.handled).toBe(true);
  expect((readNotif.next?.notifications as { unreadThreadIds: string[] }).unreadThreadIds).toEqual([]);

  const structuralMachine = applyTeamEventPatch(boot, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
    facets: ["accounts"],
  });
  expect(structuralMachine.handled).toBe(false);

  const projectUpdated = applyTeamEventPatch(boot, { type: "project.updated", projectId: "p1" });
  expect(projectUpdated.handled).toBe(false);
});

test("machine_presence online transition schedules bootstrap refresh when facets include online or machine owns model sources", () => {
  const offlineBoot: CairnBootstrap = {
    ...baseBootstrap(),
    machines: [{ id: "m1", name: "win-pc", online: false, offlineReason: "connection_lost" }],
    modelSources: {
      sources: [
        {
          runtime: "acp",
          provider: "acp:doubao",
          installed: true,
          machineId: "m1",
          runnable: false,
          models: [{ id: "doubao-pro", name: "Doubao Pro" }],
        },
      ],
    },
    routingSettings: {
      rules: [],
      ruleIssues: [{ use: "coordinator", reason: "machine_offline" }],
    },
  };

  const cameOnlineWithFacet = applyTeamEventPatch(offlineBoot, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
    offlineReason: null,
    facets: ["online"],
  });
  expect(cameOnlineWithFacet.handled).toBe(true);
  expect(cameOnlineWithFacet.changed).toBe(true);
  expect(cameOnlineWithFacet.next?.machines[0]?.online).toBe(true);
  expect(cameOnlineWithFacet.refreshBootstrap).toBe(true);

  const cameOnlineWithoutFacet = applyTeamEventPatch(offlineBoot, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
    offlineReason: null,
  });
  expect(cameOnlineWithoutFacet.handled).toBe(true);
  expect(cameOnlineWithoutFacet.changed).toBe(true);
  expect(cameOnlineWithoutFacet.refreshBootstrap).toBe(true);

  const steadyOnline = applyTeamEventPatch(cameOnlineWithFacet.next, {
    type: "machine_presence",
    machineId: "m1",
    online: true,
    offlineReason: null,
    facets: ["online"],
  });
  expect(steadyOnline.handled).toBe(true);
  expect(steadyOnline.changed).toBe(false);
  expect(steadyOnline.refreshBootstrap).toBeUndefined();
});
