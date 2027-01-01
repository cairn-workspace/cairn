import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";

const T0 = Date.parse("2027-01-01T09:30:00.000Z");

const rec = (
  globalSeq: number,
  atOffsetMs: number,
  kind: string,
  payload: Record<string, unknown>,
) => ({
  sessionId: "oar-sys-1",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: T0 + atOffsetMs,
  kind,
  payload,
});

const SCHEDULE_WAKE_PROMPT = [
  "Scheduled follow-up you set earlier:",
  "",
  "Failed checks on PR #9205 (verify-core). Inspect the failing job logs and push a fix.",
].join("\n");

const WATCH_NOTIFY_PROMPT = "Watch triggered: PR #9205 check suite finished with 1 failure on verify-core.";

test("visual acceptance: system inputs render as calm expandable dividers instead of owner bubbles", async () => {
  const handshake = await resolveActiveHandshake();
  const isBeforeCapture = handshake?.phase === "before" || getCapturePhase() === "before";

  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "en" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
    todos: [
      {
        id: "t-sys",
        title: "Watch CI checks on PR #9205",
        projectId: "p1",
        section: "working",
        phase: "building",
        seqNum: 58,
        sourceRef: "chief:coord-1",
        oarSessionId: "oar-sys-1",
      },
    ],
    machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };

  const records = [
    rec(1, 0, "user", {
      control: "prompt",
      origin: { kind: "user", source: "owner" },
      text: "Monitor PR #9205 checks and fix any failures.",
    }),
    rec(2, 2_000, "assistant", {
      text: "Watching PR #9205 checks now.",
    }),
    rec(3, 5_000, "user", {
      origin: "system",
      text: SCHEDULE_WAKE_PROMPT,
    }),
    rec(4, 7_000, "assistant", {
      text: "Inspecting the failing verify-core log.",
    }),
    rec(5, 9_000, "user", {
      origin: { kind: "notification", source: "ci" },
      text: WATCH_NOTIFY_PROMPT,
    }),
    rec(6, 11_000, "assistant", {
      text: "Pushed fix and re-running verify-core.",
    }),
  ];

  const ws = createFakeTeamWs({});
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "en-US",
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({
        cacheKey: "https://cairn.test",
        hostUrl: "https://cairn.test",
        data: bootstrap,
      }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({
        cacheKey: "https://cairn.test",
        view: { kind: "worker", todoId: "t-sys", projectId: "p1" },
      }),
    },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-sys-1/records*": {
        status: 200,
        body: { records, summary: {}, latestGlobalSeq: 6 },
      },
      "GET *api/oar/sessions/oar-sys-1/events*": {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": open\n\n",
        parts: [],
        open: true,
      } satisfies StubResponse,
    },
  });

  await app.waitUntil(() => app.texts().some((line) => line.includes("Pushed fix and re-running verify-core")), {
    timeout: 6000,
  });
  await captureStep(app, "01-system-dividers-default", { holdMs: 1200 });

  if (!isBeforeCapture) {
    expect(app.count("oar-system-input-divider")).toBe(2);
    expect(app.texts().some((line) => line.includes("Scheduled follow-up"))).toBe(true);
    expect(app.texts().some((line) => line.includes("System update"))).toBe(true);
    expect(app.texts().some((line) => line.includes("Inspect the failing job logs"))).toBe(false);

    const detailBtn = "oar-system-input-detail-oar-sys-1-1-3";
    const cardId = "oar-system-input-card-oar-sys-1-1-3";
    expect(app.shows(detailBtn)).toBe(true);
    const beforeSnap = captureLayoutSnapshot(app, {
      siblingTestIds: [detailBtn],
    });
    await app.press(detailBtn);
    await app.waitFor(cardId);
    expect(app.texts().some((line) => line.includes("Inspect the failing job logs"))).toBe(true);
    await captureStep(app, "02-system-divider-expanded", { holdMs: 1200 });

    await app.press(detailBtn);
    await app.waitUntil(() => !app.shows(cardId), { timeout: 3000 });
    assertZeroLayoutShift(
      beforeSnap,
      captureLayoutSnapshot(app, { siblingTestIds: [detailBtn] }),
      1,
    );
    await captureStep(app, "03-system-divider-collapsed", { holdMs: 800 });
  } else {
    expect(app.texts().some((line) => line.includes("Scheduled follow-up you set earlier:"))).toBe(true);
    await captureStep(app, "02-before-hold", { holdMs: 1200 });
  }
});
