import { expect, test } from "nsh/test";
import {
  isQuestionCollapsed,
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
