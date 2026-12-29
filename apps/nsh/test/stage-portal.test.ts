import { describe, expect, test } from "nsh/test";
import type { CairnTodo, RightPanelTab } from "../src/api/types";
import {
  clearLiveDraft,
  getLiveDraft,
  resetLiveDrafts,
  setLiveDraft,
} from "../src/lib/composer-draft-sync";
import {
  applyStageContextToBody,
  deriveStageContext,
  draftScopeForStageTarget,
  isStagePortalEligible,
  reduceStagePortalEscape,
  resolveStagePortalTarget,
  shouldShowStandaloneAnnotateHint,
  type StagePortalMode,
  type StagePortalTargetKind,
} from "../src/lib/stage-portal";
import {
  activeRightTabId,
  activeStageContext,
  activeView,
  bootstrapData,
  collapseStagePortal,
  dismissStageContext,
  mediaViewer,
  needsPairing,
  onboardingOpen,
  openStagePortalCompose,
  resetStagePortalState,
  resolvedStagePortalTarget,
  restoreStageContext,
  rightExpanded,
  rightOpen,
  rightTabs,
  setStagePortalTarget,
  stagePortalActive,
  stagePortalContextDismissedKey,
  stagePortalMode,
  toggleStagePortalPeek,
} from "../src/store/app-store";

const makeTodo = (id: string, title: string): Pick<CairnTodo, "id" | "title"> => ({ id, title });

const htmlTab = (id: string, attachmentId: string, fileName: string, seq: number): RightPanelTab => ({
  id,
  kind: "output-preview",
  title: fileName,
  outputItem: {
    id: `out-${attachmentId}`,
    title: fileName,
    subtitle: `v${seq}`,
    html: "<h1>Preview</h1>",
    artifact: {
      id: `art-${attachmentId}`,
      attachmentId,
      fileName,
      seq,
    },
  },
});

const appTab = (id: string, todoId: string, title: string): RightPanelTab => ({
  id,
  kind: "app",
  title,
  todoId,
});

describe("StageCoordinatorPortal pure contracts", () => {
  test("eligibility gates desktop expanded non-chat stages and fullscreen media without overlapping task-thread or side-chat", () => {
    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: true,
        activeRightTabKind: "output-preview",
        mediaViewerOpen: false,
      }),
    ).toBe(true);

    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: false,
        rightExpanded: false,
        activeRightTabKind: null,
        mediaViewerOpen: true,
      }),
    ).toBe(true);

    // Self-composing right tabs already own SharedComposerShell at the bottom
    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: true,
        activeRightTabKind: "task-thread",
        mediaViewerOpen: false,
      }),
    ).toBe(false);
    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: true,
        activeRightTabKind: "side-chat",
        mediaViewerOpen: false,
      }),
    ).toBe(false);

    // MediaViewer on top of task-thread still activates portal
    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: true,
        activeRightTabKind: "task-thread",
        mediaViewerOpen: true,
      }),
    ).toBe(true);

    // Split mode, phone, or non-workspace never activates portal
    expect(
      isStagePortalEligible({
        isPhone: false,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: false,
        activeRightTabKind: "output-preview",
        mediaViewerOpen: false,
      }),
    ).toBe(false);
    expect(
      isStagePortalEligible({
        isPhone: true,
        inWorkspace: true,
        rightOpen: true,
        rightExpanded: true,
        activeRightTabKind: "output-preview",
        mediaViewerOpen: true,
      }),
    ).toBe(false);
  });

  test("derives StageContext with multi-entity sibling isolation across HTML artifacts, TaskApps, and MediaViewer", () => {
    const todos = [makeTodo("todo-a", "Billing Export"), makeTodo("todo-b", "Auth Migration")];
    const tabA = htmlTab("tab-a", "att-a", "billing-v2.html", 2);
    const tabB = htmlTab("tab-b", "att-b", "metrics-v1.html", 1);

    const ctxA = deriveStageContext({
      rightOpen: true,
      rightExpanded: true,
      activeTab: tabA,
      mediaViewer: null,
      activeView: { kind: "coordinator" },
      todos,
    });
    const ctxB = deriveStageContext({
      rightOpen: true,
      rightExpanded: true,
      activeTab: tabB,
      mediaViewer: null,
      activeView: { kind: "coordinator" },
      todos,
    });

    expect(ctxA?.surface).toBe("output-preview");
    expect(ctxA?.label).toBe("billing-v2.html · v2");
    expect(ctxA?.workerTodoId).toBe(null);
    expect(ctxB?.key).not.toBe(ctxA?.key);
    expect(ctxB?.label).toBe("metrics-v1.html · v1");

    // TaskApp tab binds its own worker todo and never leaks sibling todo-b
    const ctxApp = deriveStageContext({
      rightOpen: true,
      rightExpanded: true,
      activeTab: appTab("tab-app-a", "todo-a", "Billing Preview"),
      mediaViewer: null,
      activeView: { kind: "coordinator" },
      todos,
    });
    expect(ctxApp?.surface).toBe("app");
    expect(ctxApp?.workerTodoId).toBe("todo-a");
    expect(ctxApp?.workerTitle).toBe("Billing Export");

    // Fullscreen media viewer takes precedence and displays 1-based index
    const ctxMedia = deriveStageContext({
      rightOpen: true,
      rightExpanded: false,
      activeTab: tabA,
      mediaViewer: {
        index: 1,
        items: [
          { attachmentId: "img-1", label: "home.png" },
          { attachmentId: "img-2", label: "checkout.png" },
        ],
      },
      activeView: { kind: "worker", todoId: "todo-b", projectId: "p1" },
      todos,
    });
    expect(ctxMedia?.surface).toBe("media");
    expect(ctxMedia?.label).toBe("checkout.png · 2 / 2");
    expect(ctxMedia?.workerTodoId).toBe("todo-b");
  });

  test("enforces default Coordinator routing, worker guard, and scope isolation", () => {
    expect(resolveStagePortalTarget("coordinator", "todo-a")).toBe("coordinator");
    expect(resolveStagePortalTarget("worker", "todo-a")).toBe("worker");
    expect(resolveStagePortalTarget("worker", null)).toBe("coordinator");

    expect(draftScopeForStageTarget("coordinator", "todo-a")).toBe("chief");
    expect(draftScopeForStageTarget("worker", "todo-a")).toBe("todo:todo-a");
    expect(draftScopeForStageTarget("worker", null)).toBe("chief");
  });

  test("enforces NoDoubleBottomPill and strict LIFO Escape stack", () => {
    expect(shouldShowStandaloneAnnotateHint({ stageActive: false, annotating: true, editingNote: false })).toBe(true);
    expect(shouldShowStandaloneAnnotateHint({ stageActive: true, annotating: true, editingNote: false })).toBe(false);
    expect(shouldShowStandaloneAnnotateHint({ stageActive: false, annotating: true, editingNote: true })).toBe(false);

    expect(
      reduceStagePortalEscape({ editingNote: true, annotating: true, stageActive: true, portalMode: "peek" }),
    ).toEqual({ action: "close-inline-note", nextMode: "peek" });
    expect(
      reduceStagePortalEscape({ editingNote: false, annotating: true, stageActive: true, portalMode: "peek" }),
    ).toEqual({ action: "exit-annotate", nextMode: "peek" });
    expect(
      reduceStagePortalEscape({ editingNote: false, annotating: false, stageActive: true, portalMode: "peek" }),
    ).toEqual({ action: "collapse-peek", nextMode: "compose" });
    expect(
      reduceStagePortalEscape({ editingNote: false, annotating: false, stageActive: true, portalMode: "compose" }),
    ).toEqual({ action: "collapse-compose", nextMode: "idle" });
    expect(
      reduceStagePortalEscape({ editingNote: false, annotating: false, stageActive: true, portalMode: "idle" }),
    ).toEqual({ action: "passthrough", nextMode: "idle" });
  });

  test("applies StageContext prefix unless dismissed or already carried by a note on the same file", () => {
    const ctx = deriveStageContext({
      rightOpen: true,
      rightExpanded: true,
      activeTab: htmlTab("tab-a", "att-a", "billing-v2.html", 2),
      mediaViewer: null,
      activeView: { kind: "coordinator" },
      todos: [],
    });
    expect(applyStageContextToBody("Make header taller", ctx, { dismissed: false, hasNoteForCurrentFile: false })).toBe(
      "> billing-v2.html · v2\n\nMake header taller",
    );
    expect(applyStageContextToBody("Make header taller", ctx, { dismissed: true, hasNoteForCurrentFile: false })).toBe(
      "Make header taller",
    );
    expect(applyStageContextToBody("Apply notes", ctx, { dismissed: false, hasNoteForCurrentFile: true })).toBe(
      "Apply notes",
    );
  });

  test("live draft sync isolates sibling scopes (chief, todo:w1, todo:w2)", () => {
    resetLiveDrafts();
    setLiveDraft("chief", "Ask coordinator");
    setLiveDraft("todo:w1", "Fix worker 1");
    setLiveDraft("todo:w2", "Fix worker 2");

    setLiveDraft("chief", "Ask coordinator updated");
    expect(getLiveDraft("chief")).toBe("Ask coordinator updated");
    expect(getLiveDraft("todo:w1")).toBe("Fix worker 1");
    expect(getLiveDraft("todo:w2")).toBe("Fix worker 2");

    clearLiveDraft("todo:w1");
    expect(getLiveDraft("todo:w1")).toBe("");
    expect(getLiveDraft("chief")).toBe("Ask coordinator updated");
    expect(getLiveDraft("todo:w2")).toBe("Fix worker 2");
    resetLiveDrafts();
  });
});

describe("StageCoordinatorPortal deterministic seeded interleaving", () => {
  test("500 seeded random transitions preserve all TLA+ invariants", () => {
    let seed = 0x51a9e01;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    let stageActive = false;
    let stageHasWorker = false;
    let annotating = false;
    let editingNote = false;
    let portalMode: StagePortalMode = "idle";
    let requestedTarget: StagePortalTargetKind = "coordinator";
    let chiefDraft = "";
    let workerDraft = "";
    let pendingNotes = 0;

    for (let step = 0; step < 500; step += 1) {
      const op = Math.floor(nextRand() * 11);
      const prevStageActive = stageActive;
      const prevChiefDraft = chiefDraft;

      switch (op) {
        case 0: // enter stage without worker
          if (!stageActive) {
            stageActive = true;
            stageHasWorker = false;
            requestedTarget = "coordinator";
            portalMode = "idle";
          }
          break;
        case 1: // enter stage with worker
          if (!stageActive) {
            stageActive = true;
            stageHasWorker = true;
            requestedTarget = "coordinator";
            portalMode = "idle";
          }
          break;
        case 2: // switch surface worker availability
          if (stageActive) {
            stageHasWorker = !stageHasWorker;
            requestedTarget = resolveStagePortalTarget(requestedTarget, stageHasWorker ? "todo-1" : null);
          }
          break;
        case 3: // exit stage to split view
          if (stageActive) {
            stageActive = false;
            stageHasWorker = false;
            portalMode = "idle";
            requestedTarget = "coordinator";
          }
          break;
        case 4: // open compose
          if (stageActive && portalMode === "idle") portalMode = "compose";
          break;
        case 5: // toggle peek
          if (stageActive) portalMode = portalMode === "peek" ? "compose" : "peek";
          break;
        case 6: // select target
          if (stageActive && portalMode !== "idle") {
            const want: StagePortalTargetKind = nextRand() < 0.5 ? "coordinator" : "worker";
            requestedTarget = resolveStagePortalTarget(want, stageHasWorker ? "todo-1" : null);
          }
          break;
        case 7: // type draft
          if (!stageActive || portalMode !== "idle") {
            const eff = resolveStagePortalTarget(requestedTarget, stageHasWorker ? "todo-1" : null);
            if (eff === "coordinator") chiefDraft = `chief-${step}`;
            else workerDraft = `worker-${step}`;
          }
          break;
        case 8: // annotate / edit / save note
          if (!annotating) {
            annotating = true;
            editingNote = false;
          } else if (!editingNote) {
            editingNote = true;
          } else {
            editingNote = false;
            pendingNotes = Math.min(2, pendingNotes + 1);
          }
          break;
        case 9: // send
          if (stageActive && portalMode !== "idle") {
            const eff = resolveStagePortalTarget(requestedTarget, stageHasWorker ? "todo-1" : null);
            const hasContent = (eff === "coordinator" ? chiefDraft : workerDraft).length > 0 || pendingNotes > 0;
            if (hasContent) {
              if (eff === "coordinator") chiefDraft = "";
              else workerDraft = "";
              pendingNotes = 0;
              annotating = false;
              editingNote = false;
            }
          }
          break;
        case 10: {
          // press Escape
          const beforeMode = portalMode;
          const res = reduceStagePortalEscape({ editingNote, annotating, stageActive, portalMode });
          if (res.action === "close-inline-note") {
            expect(res.nextMode).toBe(beforeMode);
            editingNote = false;
          } else if (res.action === "exit-annotate") {
            expect(res.nextMode).toBe(beforeMode);
            annotating = false;
          } else {
            portalMode = res.nextMode;
          }
          break;
        }
      }

      // Assert every TLA+ invariant after each transition
      const standaloneHint = shouldShowStandaloneAnnotateHint({ stageActive, annotating, editingNote });
      expect(stageActive && standaloneHint).toBe(false); // NoDoubleBottomPill
      const effectiveTarget = resolveStagePortalTarget(requestedTarget, stageHasWorker ? "todo-1" : null);
      if (effectiveTarget === "worker") {
        expect(stageActive && stageHasWorker).toBe(true); // WorkerTargetRequiresWorkerStage
      }
      if (!stageActive) {
        expect(portalMode).toBe("idle"); // PortalInactiveImpliesIdle
      }
      if (prevStageActive && !stageActive && prevChiefDraft.length > 0) {
        expect(chiefDraft).toBe(prevChiefDraft); // DraftPreservedOnRestore
      }
    }
  });
});

describe("StageCoordinatorPortal store integration", () => {
  test("reactive store signals drive eligibility, context dismissal per surface, and target switching", () => {
    needsPairing.set(false);
    onboardingOpen.set(false);
    mediaViewer.set(null);
    activeView.set({ kind: "coordinator" });
    bootstrapData.set({
      teamId: "team-1",
      user: { id: "u1", name: "Owner" },
      projects: [],
      todos: [
        { id: "todo-1", title: "Billing App", status: "in_progress", phase: "running" } as CairnTodo,
        { id: "todo-2", title: "Other Task", status: "in_progress", phase: "running" } as CairnTodo,
      ],
      machines: [],
      chiefThreads: [{ id: "chief-1", projectId: null }],
      coordinatorChief: { threadId: "chief-1" },
    } as never);

    const previewA = htmlTab("tab-html-a", "att-a", "design-a.html", 2);
    const previewB = htmlTab("tab-html-b", "att-b", "design-b.html", 1);
    const workerApp = appTab("tab-app-1", "todo-1", "Billing Live");

    rightTabs.set([previewA, previewB, workerApp]);
    activeRightTabId.set("tab-html-a");
    rightOpen.set(true);
    rightExpanded.set(false);
    resetStagePortalState();

    const desktop = { isPhone: false } as const;
    expect(stagePortalActive(desktop)).toBe(false);
    expect(stagePortalActive({ isPhone: true })).toBe(false);

    // Expand HTML preview A -> portal eligible on desktop, still ineligible on phone
    rightExpanded.set(true);
    expect(stagePortalActive(desktop)).toBe(true);
    expect(stagePortalActive({ isPhone: true })).toBe(false);
    expect(activeStageContext(desktop)?.label).toBe("design-a.html · v2");
    expect(resolvedStagePortalTarget(desktop)).toBe("coordinator");

    // Open compose -> toggle peek -> dismiss context A -> sibling B remains undismissed
    openStagePortalCompose(desktop);
    expect(stagePortalMode()).toBe("compose");
    toggleStagePortalPeek(desktop);
    expect(stagePortalMode()).toBe("peek");
    dismissStageContext(activeStageContext(desktop)!.key);
    expect(stagePortalContextDismissedKey()).toBe("output:att-a");

    activeRightTabId.set("tab-html-b");
    expect(activeStageContext(desktop)?.key).toBe("output:att-b");
    expect(stagePortalContextDismissedKey() === activeStageContext(desktop)?.key).toBe(false);

    // Switch to worker TaskApp -> default still coordinator, can switch to worker
    activeRightTabId.set("tab-app-1");
    expect(resolvedStagePortalTarget(desktop)).toBe("coordinator");
    setStagePortalTarget("worker", desktop);
    expect(resolvedStagePortalTarget(desktop)).toBe("worker");

    // Switching back to non-worker HTML resets resolved target to coordinator
    activeRightTabId.set("tab-html-a");
    expect(resolvedStagePortalTarget(desktop)).toBe("coordinator");

    restoreStageContext();
    collapseStagePortal();
    expect(stagePortalMode()).toBe("idle");

    // Clean up store state
    rightExpanded.set(false);
    rightOpen.set(false);
    resetStagePortalState();
  });
});
