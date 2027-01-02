import { expect, test } from "nsh/test";
import { groupOarRecords, oneQuotaNotice, quotaRoleOf } from "../../src/lib/work-trace";
import type { OarStreamRecord } from "../../src/api/types";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const T0 = Date.parse("2027-01-02T07:00:00.000Z");
const QUOTA = "Individual quota reached. Resets in 2h48m19s.";
const OWN_WORDS = "Put the list into your final reply. Then ask again which of the three parts to land first.";

const rec = (seq: number, kind: OarStreamRecord["kind"], payload: Record<string, unknown>, runEpoch = 1) => ({
  sessionId: "s-quiet",
  runEpoch,
  oarSeq: seq,
  globalSeq: seq,
  at: T0 + seq * 1000,
  kind,
  payload,
});
const quota = (seq: number) => rec(seq, "error", { event: "turn_ended", outcome: "failed", failure: "quota", reason: QUOTA });

const RECORDS = [
  rec(1, "user", { text: "Check the plan and tell me what is left.", origin: "user" }),
  rec(2, "assistant", { text: "Three parts are left." }),
  rec(3, "user", { text: OWN_WORDS, origin: "coordinator", clientMessageId: "message_task-1" }),
  rec(4, "assistant", { text: "Here is the list." }),
  rec(5, "user", {
    text: "[Forwarded verbatim from the owner]\n> Land the second one.\n[End of forwarded owner message]\n\n[Briefing from the Coordinator: 1 note]\nIt is the smallest.\n[End of Coordinator briefing]",
    origin: "coordinator",
    clientMessageId: "message_task-2",
  }),
  quota(6),
  rec(7, "user", { text: "continue", origin: "user", clientMessageId: "nsh-1" }),
  quota(8),
  rec(9, "tool", {
    type: "git_receipt",
    name: "git_receipt",
    stage: "ended",
    result: "ok",
    output: { branch: "cairn/task-quiet", headSha: "a".repeat(40), ahead: 2, files: ["a.ts", "b.ts"], pushed: true, reason: null },
  }),
];

async function openTask(records: unknown[], todo: Record<string, unknown> = {}) {
  const rich = createRichTimelineFixture({ now: T0 });
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
    todos: [
      { id: "t-quiet", title: "Quiet line", projectId: "p1", phase: "building", section: "working", sourceRef: "chief:coord-1", oarSessionId: "s-quiet", execution: { runtime: "antigravity", machineId: "m1" }, ...todo },
    ],
    machines: [{ id: "m1", name: "Mac", online: true, capabilities: {} }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "cairn" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };
  const network = {
    "GET *api/oar/sessions/s-quiet/records*": { status: 200, body: { records, summary: {}, latestGlobalSeq: records.length } },
    "GET *api/oar/sessions/s-quiet": { status: 200, body: { session: { id: "s-quiet", runtime: "antigravity", status: "rate_limited", machineId: "m1" } } },
    "GET *api/oar/sessions/s-quiet/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts: [], open: true },
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 900,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-quiet", projectId: "p1" } }),
    },
    network: {
      ...createFakeTeamWs(network).network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: rich.coordinatorMessages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      ...network,
    },
  });
  await app.waitFor("Quiet line");
  await app.press("Quiet line");
  await app.waitFor("Here is the list.");
  return app;
}

test("a quota stop is told once, also after another try, and carries no account or time", async () => {
  const app = await openTask(RECORDS);
  await app.waitFor("额度用完了");
  expect(app.texts().filter((text) => text.includes("额度"))).toEqual(["额度用完了"]);
  await app.press("task-limit-detail");
  await app.waitFor("task-limit-detail-card");
  expect(app.texts()).toContain(QUOTA);
});

test("what the Coordinator wrote itself is one line; what the owner said stays a bubble", async () => {
  const app = await openTask(RECORDS);
  const inCoordinator = createRichTimelineFixture().coordinatorMessages.filter((m) => m.role === "user").length;
  expect(app.count("user-bubble")).toBe(inCoordinator + 3);
  expect(app.texts().join(" ")).not.toContain("Then ask again");
  const line = app.texts().find((text) => text.includes("Put the list into your final reply."));
  expect(line).toContain("来自");
  const row = app.layout("coordinator-words-s-quiet-1-3")!;
  expect(row.height).toBeLessThanOrEqual(30);
  await app.press("coordinator-words-s-quiet-1-3-toggle");
  await app.waitFor("coordinator-words-detail-s-quiet-1-3");
  expect(app.texts().join(" ")).toContain("Then ask again");
});

test("the files of the whole branch are not shown as the work of one turn", async () => {
  const app = await openTask(RECORDS);
  expect(app.shows("files-changed-card")).toBe(false);
});

test("one quota notice per stop: progress between two stops keeps both, a switch explains its own", () => {
  const shown = (records: ReturnType<typeof rec>[], live = false) =>
    oneQuotaNotice(groupOarRecords(records), quotaRoleOf, live).map((item) => item.kind);
  expect(shown([quota(1), rec(2, "user", { text: "continue" }), quota(3)])).toEqual(["user", "error"]);
  expect(shown([quota(1), rec(2, "user", { text: "continue" }), rec(3, "assistant", { text: "On it." }), quota(4)])).toEqual([
    "error",
    "user",
    "assistant",
    "error",
  ]);
  expect(shown([quota(1), rec(2, "user", { text: "continue" }), quota(3)], true)).toEqual(["user"]);
});
