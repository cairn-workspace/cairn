import { expect, test } from "nsh/test";
import {
  createInitialStagePortalState,
  createStageHoverTracker,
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
  popoverOpen: false,
  hoveringDock: false,
  tailOpen: false,
  annotating: false,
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
    expandOnHover: true,
    canScroll: false,
    attachmentId: "img-9",
    todoId: null,
  });

  for (const kind of ["computer-live", "browser"] as const) {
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
  const htmlSurface = { kind: "html" as const, key: "tab:1", expandOnHover: true, canScroll: true, attachmentId: "att-1", todoId: null };
  const appSurface = { kind: "app" as const, key: "tab:2", expandOnHover: true, canScroll: true, attachmentId: "app:t1", todoId: "t1" };

  expect(resolveStageTarget({ kind: "coordinator" }, htmlSurface, "worker")).toEqual({ kind: "coordinator" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, htmlSurface, "coordinator")).toEqual({ kind: "project", projectId: "p1" });
  expect(resolveStageTarget({ kind: "worker", todoId: "other" }, htmlSurface, "coordinator")).toEqual({ kind: "coordinator" });
  expect(resolveStageTarget({ kind: "coordinator" }, appSurface, "worker")).toEqual({ kind: "worker", todoId: "t1" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, appSurface, "worker")).toEqual({ kind: "worker", todoId: "t1" });
  expect(resolveStageTarget({ kind: "project", projectId: "p1" }, appSurface, "coordinator")).toEqual({ kind: "project", projectId: "p1" });
});

const PILL = createInitialStagePortalState();
const OPEN = reduceStagePortal(PILL, { type: "expand-and-focus" }, NO_GUARDS);
const PIN_KEYS = Object.keys(NO_GUARDS) as (keyof StagePinGuards)[];

test("the dock starts as the pill, and no event of the page or the Coordinator opens it", () => {
  expect(PILL.dock).toBe("compact");
  for (const action of [
    { type: "incoming-reply" },
    { type: "scroll", deltaY: -400 },
    { type: "scroll", deltaY: 400 },
    { type: "hover-leave" },
    { type: "retract" },
    { type: "canvas-press" },
    { type: "close-tail" },
  ] satisfies StagePortalAction[]) {
    expect(reduceStagePortal(PILL, action, NO_GUARDS).dock).toBe("compact");
    for (const key of PIN_KEYS) {
      expect(reduceStagePortal(PILL, action, { ...NO_GUARDS, [key]: true }).dock).toBe("compact");
    }
  }
});

test("hover, press, swipe, the thread button and content the owner adds open the dock", () => {
  for (const type of ["hover-enter", "expand-and-focus", "swipe-expand", "toggle-tail", "open-tail", "owner-added-content"] as const) {
    expect(reduceStagePortal(PILL, { type }, NO_GUARDS).dock).toBe("full");
  }
});

test("after a swipe down the pointer that is still there does not open the dock again", () => {
  const swiped = reduceStagePortal(OPEN, { type: "swipe-collapse" }, NO_GUARDS);
  expect(reduceStagePortal(swiped, { type: "hover-enter" }, NO_GUARDS).dock).toBe("compact");
  expect(reduceStagePortal(swiped, { type: "expand-and-focus" }, NO_GUARDS).dock).toBe("full");
});

test("an open dock goes back to the pill on scroll, leave or a press outside, unless it is in use", () => {
  for (const action of [{ type: "scroll", deltaY: 48 }, { type: "hover-leave" }, { type: "retract" }] satisfies StagePortalAction[]) {
    expect(reduceStagePortal(OPEN, action, NO_GUARDS).dock).toBe("compact");
    for (const key of PIN_KEYS) {
      expect(reduceStagePortal(OPEN, action, { ...NO_GUARDS, [key]: true }).dock).toBe("full");
    }
  }
  expect(reduceStagePortal(OPEN, { type: "scroll", deltaY: 10 }, NO_GUARDS).dock).toBe("full");
});

test("a reply is marked unread until the thread is opened", () => {
  const unread = reduceStagePortal(PILL, { type: "incoming-reply" }, NO_GUARDS);
  expect(unread.unreadReply).toBe(true);
  expect(reduceStagePortal(unread, { type: "open-tail" }, NO_GUARDS).unreadReply).toBe(false);
  const reading = { ...OPEN, tailOpen: true };
  expect(reduceStagePortal(reading, { type: "incoming-reply" }, { ...NO_GUARDS, tailOpen: true }).unreadReply).toBe(false);
});

test("canvas press closes tail when no popover is open", () => {
  const tailOpen = { ...OPEN, tailOpen: true };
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

test("random order: the dock opens only on an action of the owner, and never closes while in use", () => {
  let seed = 0x51a9e;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const byOwner: StagePortalAction["type"][] = ["hover-enter", "expand-and-focus", "swipe-expand", "toggle-tail", "open-tail", "owner-added-content"];
  const others: StagePortalAction["type"][] = ["scroll", "hover-leave", "swipe-collapse", "incoming-reply", "close-tail", "canvas-press", "retract"];
  const all = [...byOwner, ...others];
  let state = PILL;
  for (let i = 0; i < 2000; i += 1) {
    const guards = { ...NO_GUARDS, tailOpen: state.tailOpen };
    for (const key of PIN_KEYS) if (key !== "tailOpen" && rand() < 0.15) guards[key] = true;
    const type = all[Math.floor(rand() * all.length)]!;
    const action = (type === "scroll" ? { type, deltaY: Math.round((rand() - 0.5) * 120) } : { type }) as StagePortalAction;
    const next = reduceStagePortal(state, action, guards);
    if (state.dock === "compact" && next.dock === "full") expect(byOwner).toContain(type);
    if (state.dock === "full" && next.dock === "compact" && hasStagePinGuard(guards)) expect(type).toBe("swipe-collapse");
    if (next.tailOpen) expect(next.dock).toBe("full");
    state = next;
  }
});

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, () => void>();
  return {
    schedule: (fn: () => void) => {
      const id = nextId++;
      tasks.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (id: ReturnType<typeof setTimeout>) => {
      tasks.delete(id as unknown as number);
    },
    flushAll: () => {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, fn] of entries) fn();
    },
    pending: () => tasks.size,
  };
}

test("createStageHoverTracker keeps hovered across dock-to-question moves and out-of-order events", () => {
  const timers = createFakeTimers();
  let enters = 0;
  let leaves = 0;
  const tracker = createStageHoverTracker({
    delayMs: 180,
    onEnter: () => {
      enters += 1;
    },
    onLeave: () => {
      leaves += 1;
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
  });

  // Normal crossing: leave dock, enter question before delay elapses.
  tracker.enter("dock");
  expect(tracker.isHovered()).toBe(true);
  tracker.leave("dock");
  expect(timers.pending()).toBe(1);
  tracker.enter("question");
  expect(timers.pending()).toBe(0);
  timers.flushAll();
  expect(tracker.isHovered()).toBe(true);
  expect(leaves).toBe(0);

  // Out-of-order crossing: enter question arrives before leave dock.
  tracker.enter("dock");
  tracker.enter("question");
  tracker.leave("dock");
  expect(timers.pending()).toBe(0);
  expect(tracker.isHovered()).toBe(true);
  expect(leaves).toBe(0);

  // Leaving the last active zone schedules onLeave after delay.
  tracker.leave("question");
  expect(timers.pending()).toBe(1);
  expect(leaves).toBe(0);
  timers.flushAll();
  expect(tracker.isHovered()).toBe(false);
  expect(leaves).toBe(1);
  expect(enters).toBe(4);
});

test("createStageHoverTracker releases hovered state on drop, cancelLeave, and reset", () => {
  const timers = createFakeTimers();
  let leaves = 0;
  const tracker = createStageHoverTracker({
    delayMs: 180,
    onEnter: () => {},
    onLeave: () => {
      leaves += 1;
    },
    schedule: timers.schedule,
    cancel: timers.cancel,
  });

  // Unmounting QuestionPanel while hovered drops the zone and schedules leave instead of sticking true.
  tracker.enter("question");
  expect(tracker.isHovered()).toBe(true);
  tracker.drop("question");
  expect(timers.pending()).toBe(1);
  timers.flushAll();
  expect(tracker.isHovered()).toBe(false);
  expect(leaves).toBe(1);

  // cancelLeave clears a pending leave timer without clearing hovered state.
  tracker.enter("dock");
  tracker.leave("dock");
  expect(timers.pending()).toBe(1);
  tracker.cancelLeave();
  expect(timers.pending()).toBe(0);
  expect(tracker.isHovered()).toBe(true);

  // reset clears active zones and pending timers cleanly.
  tracker.enter("question");
  tracker.reset();
  expect(timers.pending()).toBe(0);
  expect(tracker.isHovered()).toBe(false);
  timers.flushAll();
  expect(leaves).toBe(1);
});
