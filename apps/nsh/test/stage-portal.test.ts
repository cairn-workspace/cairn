import { expect, test } from "nsh/test";
import { SURFACE_PRESETS } from "../src/ui/surface-tokens";
import {
  createInitialStagePortalState,
  hasStagePinGuard,
  reduceStagePortal,
  resolveStageEscapeAction,
  resolveStageSurface,
  resolveStageTarget,
  type StagePinGuards,
  type StagePortalAction,
} from "../src/lib/stage-portal";

const NO_GUARDS: StagePinGuards = {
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

test("resolveStageSurface activates only on eligible expanded Stage surfaces and MediaViewer", () => {
  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: false,
      activeTab: { id: "t1", kind: "output-preview", title: "Spec", outputItem: { artifact: { attachmentId: "att-1" } } },
    }),
  ).toEqual({
    kind: "html",
    key: "tab:t1",
    initialDock: "compact",
    expandOnHover: true,
    canScroll: true,
    attachmentId: "att-1",
    todoId: null,
  });

  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: false,
      activeTab: { id: "t2", kind: "app", title: "Demo", todoId: "todo-42" },
    }),
  ).toEqual({
    kind: "app",
    key: "tab:t2",
    initialDock: "compact",
    expandOnHover: true,
    canScroll: true,
    attachmentId: "app:todo-42",
    todoId: "todo-42",
  });

  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: "img-9",
      rightOpen: false,
      rightExpanded: false,
      rightLeaving: false,
      activeTab: null,
    }),
  ).toEqual({
    kind: "media",
    key: "media:img-9",
    initialDock: "compact",
    expandOnHover: true,
    canScroll: false,
    attachmentId: "img-9",
    todoId: null,
  });

  for (const kind of ["computer-live", "browser", "mobile-live"] as const) {
    const res = resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: false,
      activeTab: { id: `tab-${kind}`, kind, title: kind },
    });
    expect(res?.initialDock).toBe("compact");
    expect(res?.expandOnHover).toBe(true);
  }

  for (const kind of ["outputs", "tasks", "memory", "computers"] as const) {
    const res = resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: false,
      activeTab: { id: `tab-${kind}`, kind, title: kind },
    });
    expect(res?.initialDock).toBe("compact");
    expect(res?.expandOnHover).toBe(true);
  }

  for (const kind of ["side-chat", "task-thread", "terminal", "new-tab"] as const) {
    expect(
      resolveStageSurface({
        isPhone: false,
        inWorkspace: true,
        blockingModalOpen: false,
        mediaViewerAttachmentId: null,
        rightOpen: true,
        rightExpanded: true,
        rightLeaving: false,
        activeTab: { id: `tab-${kind}`, kind, title: kind },
      }),
    ).toBe(null);
  }

  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: true,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: false,
      activeTab: { id: "t1", kind: "output-preview", title: "Spec" },
    }),
  ).toBe(null);

  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: false,
      rightLeaving: false,
      activeTab: { id: "t1", kind: "output-preview", title: "Spec" },
    }),
  ).toBe(null);

  expect(
    resolveStageSurface({
      isPhone: true,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: "img-9",
      rightOpen: false,
      rightExpanded: false,
      rightLeaving: false,
      activeTab: null,
    }),
  ).toBe(null);

  expect(
    resolveStageSurface({
      isPhone: false,
      inWorkspace: true,
      blockingModalOpen: false,
      mediaViewerAttachmentId: null,
      rightOpen: true,
      rightExpanded: true,
      rightLeaving: true,
      activeTab: { id: "t1", kind: "output-preview", title: "Spec" },
    }),
  ).toBe(null);
});

test("resolveStageTarget defaults to Coordinator or active project and scopes worker toggle to matching TaskApp", () => {
  const htmlSurface = { kind: "html" as const, key: "tab:1", initialDock: "full" as const, expandOnHover: true, canScroll: true, attachmentId: "att-1", todoId: null };
  const appSurface = { kind: "app" as const, key: "tab:2", initialDock: "full" as const, expandOnHover: true, canScroll: true, attachmentId: "app:t1", todoId: "t1" };

  expect(resolveStageTarget({ kind: "coordinator" }, htmlSurface, "worker")).toEqual({ kind: "coordinator" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, htmlSurface, "coordinator")).toEqual({ kind: "project", projectId: "p1" });
  expect(resolveStageTarget({ kind: "worker", todoId: "other" }, htmlSurface, "coordinator")).toEqual({ kind: "coordinator" });
  expect(resolveStageTarget({ kind: "coordinator" }, appSurface, "worker")).toEqual({ kind: "worker", todoId: "t1" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, appSurface, "worker")).toEqual({ kind: "worker", todoId: "t1" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, appSurface, "coordinator")).toEqual({ kind: "project", projectId: "p1" });
});

const ACTIVE_PIN_GUARD_KEYS: (keyof StagePinGuards)[] = [
  "inputFocused",
  "hasAttachments",
  "hasQuote",
  "popoverOpen",
  "hoveringDock",
  "tailOpen",
  "annotating",
];

const NON_PIN_GUARD_KEYS: (keyof StagePinGuards)[] = [
  "hasDraft",
  "running",
  "needsYou",
];

test("scroll down retracts only when active owner pin guards are clear", () => {
  const initial = createInitialStagePortalState("full");
  const retracted = reduceStagePortal(initial, { type: "scroll", deltaY: 20, scrollY: 120, atBottom: false }, NO_GUARDS);
  expect(retracted.dock).toBe("compact");

  const smallStep = reduceStagePortal(initial, { type: "scroll", deltaY: 10, scrollY: 10, atBottom: false }, NO_GUARDS);
  expect(smallStep.dock).toBe("full");

  for (const key of ACTIVE_PIN_GUARD_KEYS) {
    const guards: StagePinGuards = { ...NO_GUARDS, [key]: true };
    expect(hasStagePinGuard(guards)).toBe(true);
    const next = reduceStagePortal(initial, { type: "scroll", deltaY: 48, scrollY: 480, atBottom: false }, guards);
    expect(next.dock).toBe("full");
  }

  for (const key of NON_PIN_GUARD_KEYS) {
    const guards: StagePinGuards = { ...NO_GUARDS, [key]: true };
    expect(hasStagePinGuard(guards)).toBe(false);
    const next = reduceStagePortal(initial, { type: "scroll", deltaY: 48, scrollY: 480, atBottom: false }, guards);
    expect(next.dock).toBe("compact");
  }
});

test("compact pill never auto-opens on reset, working, asking, reply, half-written draft, or scroll", () => {
  const compact = createInitialStagePortalState("compact");

  for (const key of [...ACTIVE_PIN_GUARD_KEYS, ...NON_PIN_GUARD_KEYS]) {
    const reset = reduceStagePortal(compact, { type: "reset", initialDock: "compact" }, { ...NO_GUARDS, [key]: true });
    expect(reset.dock).toBe("compact");
  }

  expect(reduceStagePortal(compact, { type: "scroll", deltaY: 4, scrollY: 999, atBottom: true }, NO_GUARDS).dock).toBe("compact");
  expect(reduceStagePortal(compact, { type: "scroll", deltaY: -80, scrollY: 200, atBottom: false }, NO_GUARDS).dock).toBe("compact");
  expect(reduceStagePortal(compact, { type: "scroll", deltaY: 40, scrollY: 400, atBottom: false }, { ...NO_GUARDS, inputFocused: true }).dock).toBe("compact");

  const replied = reduceStagePortal(compact, { type: "incoming-reply" }, NO_GUARDS);
  expect(replied.dock).toBe("compact");
  expect(replied.unreadReply).toBe(true);
  expect(reduceStagePortal({ ...compact, tailOpen: true }, { type: "incoming-reply" }, { ...NO_GUARDS, tailOpen: true }).unreadReply).toBe(false);

  expect(reduceStagePortal(compact, { type: "noop" }, { ...NO_GUARDS, running: true, needsYou: true, hasDraft: true }).dock).toBe("compact");
});

test("only owner actions expand the compact pill and hover-leave retracts when owner guards are clear", () => {
  const compact = createInitialStagePortalState("compact");
  expect(reduceStagePortal(compact, { type: "hover-enter" }, NO_GUARDS).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "expand-and-focus" }, NO_GUARDS).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "swipe-expand" }, NO_GUARDS).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "toggle-tail" }, NO_GUARDS).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "open-tail" }, NO_GUARDS).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "guard-activated" }, { ...NO_GUARDS, hasAttachments: true }).dock).toBe("full");
  expect(reduceStagePortal(compact, { type: "guard-activated" }, { ...NO_GUARDS, hasQuote: true }).dock).toBe("full");

  expect(reduceStagePortal(createInitialStagePortalState("full"), { type: "hover-leave" }, NO_GUARDS).dock).toBe("compact");
  expect(reduceStagePortal(createInitialStagePortalState("full"), { type: "hover-leave" }, { ...NO_GUARDS, running: true, needsYou: true, hasDraft: true }).dock).toBe("compact");
  expect(reduceStagePortal(createInitialStagePortalState("full"), { type: "hover-leave" }, { ...NO_GUARDS, inputFocused: true }).dock).toBe("full");
});

test("canvas press closes tail when no popover is open", () => {
  const tailOpen = { ...createInitialStagePortalState("full"), tailOpen: true };
  expect(reduceStagePortal(tailOpen, { type: "canvas-press" }, { ...NO_GUARDS, tailOpen: true }).tailOpen).toBe(false);
  expect(reduceStagePortal(tailOpen, { type: "canvas-press" }, { ...NO_GUARDS, tailOpen: true, popoverOpen: true }).tailOpen).toBe(true);
});

test("resolveStageEscapeAction follows strict LIFO order", () => {
  expect(
    resolveStageEscapeAction({
      popoverOpen: true,
      hasQuestion: true,
      tailOpen: true,
      inputFocused: true,
      annotating: true,
    }),
  ).toBe("close-popover");

  expect(
    resolveStageEscapeAction({
      popoverOpen: false,
      hasQuestion: true,
      tailOpen: true,
      inputFocused: true,
      annotating: true,
    }),
  ).toBe("dismiss-question");

  expect(
    resolveStageEscapeAction({
      popoverOpen: false,
      hasQuestion: false,
      tailOpen: true,
      inputFocused: true,
      annotating: true,
    }),
  ).toBe("close-tail");

  expect(
    resolveStageEscapeAction({
      popoverOpen: false,
      hasQuestion: false,
      tailOpen: false,
      inputFocused: true,
      annotating: true,
    }),
  ).toBe("blur-input");

  expect(
    resolveStageEscapeAction({
      popoverOpen: false,
      hasQuestion: false,
      tailOpen: false,
      inputFocused: false,
      annotating: true,
    }),
  ).toBe("exit-annotate");

  expect(
    resolveStageEscapeAction({
      popoverOpen: false,
      hasQuestion: false,
      tailOpen: false,
      inputFocused: false,
      annotating: false,
    }),
  ).toBe("passthrough");
});

test("retract-to-default collapses compact surfaces only when active owner pin guards are clear", () => {
  const expanded = createInitialStagePortalState("full");
  const collapsed = reduceStagePortal(
    expanded,
    { type: "retract-to-default", defaultDock: "compact" },
    NO_GUARDS,
  );
  expect(collapsed.dock).toBe("compact");
  expect(collapsed.upAccum).toBe(0);

  const staysFullForDefault = reduceStagePortal(
    expanded,
    { type: "retract-to-default", defaultDock: "full" },
    NO_GUARDS,
  );
  expect(staysFullForDefault.dock).toBe("full");

  for (const key of ACTIVE_PIN_GUARD_KEYS) {
    const guards: StagePinGuards = { ...NO_GUARDS, [key]: true };
    const next = reduceStagePortal(
      expanded,
      { type: "retract-to-default", defaultDock: "compact" },
      guards,
    );
    expect(next.dock).toBe("full");
  }

  for (const key of NON_PIN_GUARD_KEYS) {
    const guards: StagePinGuards = { ...NO_GUARDS, [key]: true };
    const next = reduceStagePortal(
      expanded,
      { type: "retract-to-default", defaultDock: "compact" },
      guards,
    );
    expect(next.dock).toBe("compact");
  }
});

test("question card surface preset shares the composer glass shadow edge", () => {
  expect(SURFACE_PRESETS.question.boxShadow).toBe(SURFACE_PRESETS.composer.boxShadow);
});
