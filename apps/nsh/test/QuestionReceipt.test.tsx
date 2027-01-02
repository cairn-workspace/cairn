import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { open } from "./open-app";

const startScenario = (opts: {
  requestId: string;
  card: Record<string, unknown>;
  todos?: Array<Record<string, unknown>>;
  trailingMessages?: number;
}) => {
  let settled: Record<string, unknown> = { status: "pending", answers: null };
  let bootstrapHits = 0;
  const currentCard = () => ({ kind: "ask_user_question", requestId: opts.requestId, ...opts.card, ...settled });
  const trailing = Array.from({ length: opts.trailingMessages ?? 0 }, (_, idx) => ({
    id: `later-${idx + 1}`,
    role: idx % 2 === 0 ? "user" : "assistant",
    content: `Follow-up conversation turn ${idx + 1}`,
    createdAt: 10 + idx,
  }));
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": () => {
      bootstrapHits += 1;
      return {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "proj-1", name: "Cairn", path: "/tmp/cairn" }],
          todos: opts.todos ?? [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      };
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          { id: opts.requestId, role: "assistant", content: JSON.stringify(currentCard()), createdAt: 1 },
          ...trailing,
          {
            id: "quick-replies-step-1",
            role: "system",
            content: JSON.stringify({
              kind: "quick_replies",
              stepId: "step-1",
              replies: ["Continue", "Inspect logs"],
            }),
            createdAt: 100,
          },
        ],
      },
    }),
    [`POST *questions/${opts.requestId}/answer`]: (request) => {
      settled = { status: "answered", answers: JSON.parse(String(request.body)).answers };
      return { status: 200, body: currentCard() };
    },
    "GET *oar/sessions*": () => ({
      status: 200,
      body: { sessions: [], records: [], hasMore: false },
    }),
  };
  return {
    open: () =>
      open("../App.tsx", {
        platform: "macos",
        width: 1280,
        height: 820,
        storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
        network,
      }),
    bootstrapHits: () => bootstrapHits,
  };
};

test("answering a parked merge confirmation card refreshes bootstrap, shows toast, and keeps quick replies unobstructed", async () => {
  const scenario = startScenario({
    requestId: "ask-merge-1",
    trailingMessages: 6,
    todos: [
      {
        id: "todo-merge-1",
        title: "Ship merge receipt",
        projectId: "proj-1",
        section: "needs_input",
        phase: "waiting_merge",
        latestBuildId: "sess-merge-1",
      },
    ],
    card: {
      todoId: "todo-merge-1",
      parkedAt: 1,
      merge: { sessionId: "sess-merge-1", headSha: "abc1234", option: "Merge to main" },
      questions: [
        {
          header: "Merge",
          question: "Merge Ship merge receipt to main?",
          options: [{ label: "Merge to main", description: "main · abc1234 · 3 files", recommended: true }, { label: "Revise", description: "Keep editing in worktree" }],
        },
      ],
    },
  });
  const app = await scenario.open();
  await app.waitFor("question-panel");
  if (await app.screenshot("dist/nsh-screenshots/merge-card-before.png").then(() => true, () => false)) await new Promise((r) => setTimeout(r, 1200));
  const hitsBefore = scenario.bootstrapHits();
  await app.press("question-option-1");
  await app.waitUntil(() => !app.shows("question-panel"));
  await app.waitUntil(() => scenario.bootstrapHits() > hitsBefore);
  expect(app.shows("settled-receipt-ask-merge-1")).toBe(false);
  expect(app.shows("quick-replies")).toBe(true);
  await app.waitUntil(() => {
    const text = app.texts().join(" ");
    return text.includes("正在合并") || text.includes("Merging");
  });
  if (await app.screenshot("dist/nsh-screenshots/merge-card-after.png").then(() => true, () => false)) await new Promise((r) => setTimeout(r, 1200));
});

test("answering a worker ask_user card refreshes bootstrap, shows toast, and renders no bottom receipt banner", async () => {
  const scenario = startScenario({
    requestId: "ask-worker-1",
    trailingMessages: 4,
    todos: [
      {
        id: "todo-worker-1",
        title: "Deploy staging worker",
        projectId: "proj-1",
        section: "needs_input",
        phase: "waiting_input",
        latestBuildId: "sess-worker-1",
      },
    ],
    card: {
      todoId: "todo-worker-1",
      askedFor: ["oar:question:sess-worker-1"],
      questions: [
        {
          header: "Deploy",
          question: "Continue deploying to staging?",
          options: [{ label: "Continue", description: "Run staging deploy now" }, { label: "Hold", description: "Pause worker until ready" }],
        },
      ],
    },
  });
  const app = await scenario.open();
  await app.waitFor("question-panel");
  const hitsBefore = scenario.bootstrapHits();
  await app.press("question-option-1");
  await app.waitUntil(() => !app.shows("question-panel"));
  await app.waitUntil(() => scenario.bootstrapHits() > hitsBefore);
  expect(app.shows("settled-receipt-ask-worker-1")).toBe(false);
  expect(app.shows("quick-replies")).toBe(true);
  await app.waitUntil(() => {
    const text = app.texts().join(" ");
    return text.includes("已继续") || text.includes("Resumed");
  });
  if (await app.screenshot("dist/nsh-screenshots/worker-card-after.png").then(() => true, () => false)) await new Promise((r) => setTimeout(r, 1200));
});

test("answering a coordinator ask_user card closes cleanly, refreshes bootstrap, and renders no bottom receipt banner", async () => {
  const scenario = startScenario({
    requestId: "ask-coord-1",
    trailingMessages: 4,
    card: {
      questions: [
        {
          header: "Channel",
          question: "Which release channel?",
          options: [{ label: "Stable", recommended: true }, { label: "Beta", description: "Soak for 24h first" }],
        },
      ],
    },
  });
  const app = await scenario.open();
  await app.waitFor("question-panel");
  const hitsBefore = scenario.bootstrapHits();
  await app.press("question-option-2");
  await app.waitUntil(() => !app.shows("question-panel"));
  await app.waitUntil(() => scenario.bootstrapHits() > hitsBefore);
  expect(app.shows("settled-receipt-ask-coord-1")).toBe(false);
  expect(app.shows("quick-replies")).toBe(true);
  await app.press("question-receipt-toggle-ask-coord-1");
  await app.waitUntil(() => app.texts().join(" ").includes("Beta"));
});
