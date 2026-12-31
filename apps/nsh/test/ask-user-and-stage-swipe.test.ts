import { expect, test } from "nsh/test";
import {
  getCollapsedQuestionIds,
  hydrateCollapsedQuestions,
  isQuestionCollapsed,
  MAX_COLLAPSED_QUESTIONS,
  parseCollapsedQuestionIds,
  pruneCollapsedQuestions,
  questionCardOf,
  resetCollapsedQuestions,
  setQuestionCollapsed,
} from "../src/lib/pending-question";
import {
  createInitialStagePortalState,
  decideStageSwipe,
  reduceStagePortal,
  type StagePinGuards,
} from "../src/lib/stage-portal";

const IDLE_GUARDS: StagePinGuards = {
  inputFocused: false,
  hasDraft: false,
  hasAttachments: false,
  hasQuote: false,
  popoverOpen: false,
  hoveringDock: false,
  tailOpen: false,
  annotating: false,
  running: false,
  needsYou: false,
};

test("parses coordinator and worker origin from question content", () => {
  const coord = questionCardOf({
    kind: "ask_user_question",
    requestId: "req-1",
    status: "pending",
    questions: [{ header: "H", question: "Q?", options: [] }],
    origin: { kind: "coordinator" },
  });
  expect(coord?.origin).toEqual({ kind: "coordinator" });

  const worker = questionCardOf({
    kind: "ask_user_question",
    requestId: "req-2",
    status: "pending",
    questions: [{ header: "H", question: "Q?", options: [] }],
    origin: { kind: "worker", todoId: "t-1", title: "Ship checkout" },
  });
  expect(worker?.origin).toEqual({ kind: "worker", todoId: "t-1", title: "Ship checkout" });
});

test("persists collapsed state by requestId across queries", () => {
  resetCollapsedQuestions();
  expect(isQuestionCollapsed("req-persist")).toBe(false);
  setQuestionCollapsed("req-persist", true);
  expect(isQuestionCollapsed("req-persist")).toBe(true);
  setQuestionCollapsed("req-persist", false);
  expect(isQuestionCollapsed("req-persist")).toBe(false);
});

test("stage portal swipe down collapses to compact pill and swipe up restores full dock", () => {
  expect(decideStageSwipe(36, 4, "full")).toBe("collapse");
  expect(decideStageSwipe(10, 0, "full")).toBeNull();
  expect(decideStageSwipe(-36, 4, "compact")).toBe("expand");

  const start = { ...createInitialStagePortalState("full"), tailOpen: true };
  const collapsed = reduceStagePortal(start, { type: "swipe-collapse" }, { ...IDLE_GUARDS, needsYou: true });
  expect(collapsed.dock).toBe("compact");
  expect(collapsed.tailOpen).toBe(false);

  const afterHover = reduceStagePortal(collapsed, { type: "hover-enter" }, { ...IDLE_GUARDS, hoveringDock: true });
  expect(afterHover.dock).toBe("compact");

  const restored = reduceStagePortal(afterHover, { type: "swipe-expand" }, IDLE_GUARDS);
  expect(restored.dock).toBe("full");
});


test("parses, deduplicates, and caps persisted collapsed question ids gracefully", () => {
  expect(parseCollapsedQuestionIds(null)).toEqual([]);
  expect(parseCollapsedQuestionIds("")).toEqual([]);
  expect(parseCollapsedQuestionIds("{corrupt")).toEqual([]);
  expect(parseCollapsedQuestionIds(JSON.stringify({ req: true }))).toEqual([]);
  expect(parseCollapsedQuestionIds(JSON.stringify(["a", "", "  ", 42, "b", "a"]))).toEqual(["b", "a"]);

  const overCap = Array.from({ length: MAX_COLLAPSED_QUESTIONS + 15 }, (_, i) => `req-${i}`);
  const parsed = parseCollapsedQuestionIds(JSON.stringify(overCap));
  expect(parsed).toHaveLength(MAX_COLLAPSED_QUESTIONS);
  expect(parsed[0]).toBe("req-15");
  expect(parsed[parsed.length - 1]).toBe(`req-${MAX_COLLAPSED_QUESTIONS + 14}`);
});

test("hydrates collapsed questions without overwriting concurrent toggles and caps active map", () => {
  resetCollapsedQuestions();
  for (let i = 0; i < MAX_COLLAPSED_QUESTIONS + 5; i += 1) {
    setQuestionCollapsed(`q-${i}`, true);
  }
  expect(getCollapsedQuestionIds()).toHaveLength(MAX_COLLAPSED_QUESTIONS);
  expect(isQuestionCollapsed("q-0")).toBe(false);
  expect(isQuestionCollapsed(`q-${MAX_COLLAPSED_QUESTIONS + 4}`)).toBe(true);

  resetCollapsedQuestions();
  setQuestionCollapsed("live-collapsed", true);
  const changed = hydrateCollapsedQuestions(
    ["persisted-keep", "live-expanded"],
    new Set(["live-expanded", "live-collapsed"]),
  );
  expect(changed).toBe(true);
  expect(isQuestionCollapsed("persisted-keep")).toBe(true);
  expect(isQuestionCollapsed("live-collapsed")).toBe(true);
  expect(isQuestionCollapsed("live-expanded")).toBe(false);
});

test("prunes settled and stale collapsed question ids while preserving multi-thread pending ids", () => {
  resetCollapsedQuestions();
  setQuestionCollapsed("req-pending", true);
  setQuestionCollapsed("req-answered", true);
  setQuestionCollapsed("req-stale", true);
  setQuestionCollapsed("req-other-thread", true);

  const messages = [
    {
      id: "m1",
      role: "assistant" as const,
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "req-pending",
        status: "pending",
        questions: [{ header: "H", question: "Q1?", options: [] }],
      }),
      createdAt: 1,
    },
    {
      id: "m2",
      role: "assistant" as const,
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "req-answered",
        status: "answered",
        answers: [{ header: "H", choices: ["Yes"] }],
        questions: [{ header: "H", question: "Q2?", options: [] }],
      }),
      createdAt: 2,
    },
  ];

  const multiThreadBoot = {
    teamId: "t1",
    user: { id: "u1", name: "Alex" },
    projects: [],
    todos: [],
    machines: [],
    chiefThreads: [
      { id: "chief-1", projectId: null, title: "Coordinator" },
      { id: "chief-2", projectId: "p1", title: "Project" },
    ],
  };
  expect(pruneCollapsedQuestions(messages, new Map(), multiThreadBoot)).toBe(true);
  expect(isQuestionCollapsed("req-answered")).toBe(false);
  expect(isQuestionCollapsed("req-pending")).toBe(true);
  expect(isQuestionCollapsed("req-other-thread")).toBe(true);

  const singleThreadBoot = {
    ...multiThreadBoot,
    chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
  };
  expect(pruneCollapsedQuestions(messages, new Map(), singleThreadBoot)).toBe(true);
  expect(isQuestionCollapsed("req-pending")).toBe(true);
  expect(isQuestionCollapsed("req-stale")).toBe(false);
  expect(isQuestionCollapsed("req-other-thread")).toBe(false);
});
