import { computed, signal, untracked } from "nsh";
import type { ActiveView, RightPanelTabKind } from "../api/types";
import type { StageScrollSignal } from "./output-preview";

export const STAGE_SCROLL_RETRACT_PX = 14;
export const STAGE_SCROLL_EXPAND_PX = 44;
export const STAGE_SWIPE_THRESHOLD_PX = 28;

export type StageSurfaceKind = "html" | "app" | "media" | "panel";
export type StageDockMode = "full" | "compact";
export type StageTargetMode = "coordinator" | "worker";

export interface StageTabLike {
  id: string;
  kind: RightPanelTabKind;
  title: string;
  todoId?: string | null;
  outputItem?: { artifact: { attachmentId: string } } | null;
}

export interface StageSurface {
  kind: StageSurfaceKind;
  key: string;
  initialDock: StageDockMode;
  expandOnHover: boolean;
  canScroll: boolean;
  attachmentId: string | null;
  todoId: string | null;
}

export interface StagePinGuards {
  inputFocused: boolean;
  hasDraft: boolean;
  hasAttachments: boolean;
  hasQuote: boolean;
  popoverOpen: boolean;
  hoveringDock: boolean;
  tailOpen: boolean;
  annotating: boolean;
  running: boolean;
  needsYou: boolean;
}

export interface StagePortalState {
  dock: StageDockMode;
  tailOpen: boolean;
  upAccum: number;
  unreadReply: boolean;
  userCollapsed?: boolean;
}

export type StagePortalAction =
  | { type: "scroll"; deltaY: number; scrollY: number; atBottom: boolean }
  | { type: "hover-enter" }
  | { type: "hover-leave" }
  | { type: "expand-and-focus" }
  | { type: "swipe-collapse" }
  | { type: "swipe-expand" }
  | { type: "guard-activated" }
  | { type: "incoming-reply" }
  | { type: "toggle-tail" }
  | { type: "open-tail" }
  | { type: "close-tail" }
  | { type: "canvas-press" }
  | { type: "reset"; initialDock: StageDockMode }
  | { type: "retract-to-default"; defaultDock: StageDockMode }
  | { type: "noop" };

export function decideStageSwipe(
  deltaY: number,
  deltaX: number,
  dock: StageDockMode,
): "collapse" | "expand" | null {
  if (Math.abs(deltaY) < STAGE_SWIPE_THRESHOLD_PX) return null;
  if (Math.abs(deltaY) < Math.abs(deltaX)) return null;
  if (dock === "full" && deltaY >= STAGE_SWIPE_THRESHOLD_PX) return "collapse";
  if (dock === "compact" && deltaY <= -STAGE_SWIPE_THRESHOLD_PX) return "expand";
  return null;
}

export type StageEscapeAction =
  | "close-popover"
  | "dismiss-question"
  | "close-tail"
  | "blur-input"
  | "exit-annotate"
  | "passthrough";

const COMPACT_PANEL_KINDS = new Set<RightPanelTabKind>(["computer-live", "browser", "mobile-live"]);
const FULL_PANEL_KINDS = new Set<RightPanelTabKind>(["outputs", "tasks", "memory", "computers"]);

export function stagePortalOwnsTab(kind: RightPanelTabKind): boolean {
  return kind === "output-preview" || kind === "app" || COMPACT_PANEL_KINDS.has(kind) || FULL_PANEL_KINDS.has(kind);
}

export function resolveStageSurface(input: {
  isPhone: boolean;
  inWorkspace: boolean;
  blockingModalOpen: boolean;
  mediaViewerAttachmentId: string | null;
  rightOpen: boolean;
  rightExpanded: boolean;
  rightLeaving: boolean;
  activeTab: StageTabLike | null;
}): StageSurface | null {
  if (input.isPhone || !input.inWorkspace || input.blockingModalOpen) return null;
  if (input.mediaViewerAttachmentId) {
    return {
      kind: "media",
      key: `media:${input.mediaViewerAttachmentId}`,
      initialDock: "compact",
      expandOnHover: true,
      canScroll: false,
      attachmentId: input.mediaViewerAttachmentId,
      todoId: null,
    };
  }
  if (!input.rightOpen || !input.rightExpanded || input.rightLeaving || !input.activeTab) return null;
  const tab = input.activeTab;
  if (tab.kind === "output-preview") {
    return {
      kind: "html",
      key: `tab:${tab.id}`,
      initialDock: "compact",
      expandOnHover: true,
      canScroll: true,
      attachmentId: tab.outputItem?.artifact.attachmentId ?? null,
      todoId: null,
    };
  }
  if (tab.kind === "app") {
    const todoId = tab.todoId ?? null;
    return {
      kind: "app",
      key: `tab:${tab.id}`,
      initialDock: "compact",
      expandOnHover: true,
      canScroll: true,
      attachmentId: todoId ? `app:${todoId}` : null,
      todoId,
    };
  }
  if (COMPACT_PANEL_KINDS.has(tab.kind)) {
    return {
      kind: "panel",
      key: `tab:${tab.id}`,
      initialDock: "compact",
      expandOnHover: true,
      canScroll: false,
      attachmentId: null,
      todoId: null,
    };
  }
  if (FULL_PANEL_KINDS.has(tab.kind)) {
    return {
      kind: "panel",
      key: `tab:${tab.id}`,
      initialDock: "compact",
      expandOnHover: true,
      canScroll: true,
      attachmentId: null,
      todoId: null,
    };
  }
  return null;
}

export function resolveStageTarget(
  activeView: ActiveView,
  surface: StageSurface | null,
  mode: StageTargetMode,
): ActiveView {
  if (mode === "worker" && surface?.kind === "app" && surface.todoId) {
    return { kind: "worker", todoId: surface.todoId };
  }
  if (activeView.kind === "project") return activeView;
  return { kind: "coordinator" };
}

export function hasStagePinGuard(guards: StagePinGuards): boolean {
  return (
    guards.inputFocused ||
    guards.hasDraft ||
    guards.hasAttachments ||
    guards.hasQuote ||
    guards.popoverOpen ||
    guards.hoveringDock ||
    guards.tailOpen ||
    guards.annotating ||
    guards.running ||
    guards.needsYou
  );
}

export function createInitialStagePortalState(initialDock: StageDockMode = "full"): StagePortalState {
  return {
    dock: initialDock,
    tailOpen: false,
    upAccum: 0,
    unreadReply: false,
    userCollapsed: false,
  };
}

export function reduceStagePortal(
  state: StagePortalState,
  action: StagePortalAction,
  guards: StagePinGuards,
): StagePortalState {
  const pinned = hasStagePinGuard(guards);
  switch (action.type) {
    case "reset":
      return {
        dock: pinned ? "full" : action.initialDock,
        tailOpen: false,
        upAccum: 0,
        unreadReply: false,
        userCollapsed: false,
      };
    case "swipe-collapse":
      return {
        ...state,
        dock: "compact",
        tailOpen: false,
        upAccum: 0,
        userCollapsed: true,
      };
    case "swipe-expand":
    case "expand-and-focus":
      return {
        ...state,
        dock: "full",
        upAccum: 0,
        userCollapsed: false,
      };
    case "hover-enter":
    case "guard-activated":
      if (state.userCollapsed) return state;
      return {
        ...state,
        dock: "full",
        upAccum: 0,
      };
    case "hover-leave":
      if (pinned) return state;
      return {
        ...state,
        dock: "compact",
        tailOpen: false,
        upAccum: 0,
      };
    case "incoming-reply":
      return {
        ...state,
        dock: "full",
        upAccum: 0,
        unreadReply: state.tailOpen ? false : true,
      };
    case "toggle-tail": {
      const nextOpen = !state.tailOpen;
      return {
        ...state,
        tailOpen: nextOpen,
        dock: "full",
        upAccum: 0,
        unreadReply: nextOpen ? false : state.unreadReply,
        userCollapsed: false,
      };
    }
    case "open-tail":
      return {
        ...state,
        tailOpen: true,
        dock: "full",
        upAccum: 0,
        unreadReply: false,
        userCollapsed: false,
      };
    case "close-tail":
      return {
        ...state,
        tailOpen: false,
      };
    case "canvas-press":
      if (guards.popoverOpen) return state;
      return state.tailOpen ? { ...state, tailOpen: false } : state;
    case "scroll": {
      if (action.atBottom) {
        return state.dock === "full" && state.upAccum === 0
          ? state
          : { ...state, dock: "full", upAccum: 0 };
      }
      if (action.deltaY > 0) {
        if (!pinned && action.deltaY > STAGE_SCROLL_RETRACT_PX) {
          return {
            ...state,
            dock: "compact",
            tailOpen: false,
            upAccum: 0,
          };
        }
        const tuckTail = state.tailOpen && !guards.popoverOpen && action.deltaY > STAGE_SCROLL_RETRACT_PX;
        if (state.upAccum === 0 && !tuckTail && (!pinned || state.dock === "full")) return state;
        return {
          ...state,
          dock: pinned ? "full" : state.dock,
          tailOpen: tuckTail ? false : state.tailOpen,
          upAccum: 0,
        };
      }
      if (action.deltaY < 0) {
        if (state.dock === "compact") {
          const nextUp = state.upAccum + Math.abs(action.deltaY);
          if (nextUp > STAGE_SCROLL_EXPAND_PX) {
            return { ...state, dock: "full", upAccum: 0 };
          }
          return { ...state, upAccum: nextUp };
        }
        return state.upAccum === 0 ? state : { ...state, upAccum: 0 };
      }
      return state;
    }
    case "retract-to-default":
      if (pinned || action.defaultDock !== "compact") return state;
      return state.dock === "compact" && state.upAccum === 0
        ? state
        : { ...state, dock: "compact", upAccum: 0 };
    case "noop":
      return !state.userCollapsed && pinned && state.dock !== "full" ? { ...state, dock: "full", upAccum: 0 } : state;
  }
}

export function resolveStageEscapeAction(input: {
  popoverOpen: boolean;
  hasQuestion: boolean;
  tailOpen: boolean;
  inputFocused: boolean;
  annotating: boolean;
}): StageEscapeAction {
  if (input.popoverOpen) return "close-popover";
  if (input.hasQuestion) return "dismiss-question";
  if (input.tailOpen) return "close-tail";
  if (input.inputFocused) return "blur-input";
  if (input.annotating) return "exit-annotate";
  return "passthrough";
}

export interface StagePortalRuntime {
  active: () => boolean;
  tailOpen: () => boolean;
  capturingKeys: () => boolean;
}

let activeRuntime: StagePortalRuntime | null = null;
const portalRuntime = signal<StagePortalRuntime | null>(null);

export function bindStagePortalRuntime(runtime: StagePortalRuntime): () => void {
  activeRuntime = runtime;
  queueMicrotask(() => {
    if (activeRuntime === runtime) portalRuntime.set(runtime);
  });
  return () => {
    if (activeRuntime === runtime) {
      activeRuntime = null;
      queueMicrotask(() => {
        if (untracked(portalRuntime) === runtime) portalRuntime.set(null);
      });
    }
  };
}

export const stagePortalActive = computed(() => (portalRuntime() ?? activeRuntime)?.active() ?? false);
export const stagePortalTailOpen = computed(() => (portalRuntime() ?? activeRuntime)?.tailOpen() ?? false);
export const stagePortalCapturingKeys = computed(() => (portalRuntime() ?? activeRuntime)?.capturingKeys() ?? false);

type StageEventListener = {
  onScroll?: (event: StageScrollSignal) => void;
  onCanvasPress?: () => void;
};

const eventListeners = new Set<StageEventListener>();

export function subscribeStagePortalEvents(listener: StageEventListener): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function notifyStageScroll(event: StageScrollSignal): void {
  for (const listener of eventListeners) listener.onScroll?.(event);
}

export function notifyStageCanvasPress(): void {
  for (const listener of eventListeners) listener.onCanvasPress?.();
}

export interface StagePortalCommands {
  toggleTail: () => void;
  tuckTail: () => void;
}

let activeCommands: StagePortalCommands | null = null;

export function registerStagePortalCommands(commands: StagePortalCommands): () => void {
  activeCommands = commands;
  return () => {
    if (activeCommands === commands) activeCommands = null;
  };
}

export function requestStagePortalToggleTail(): void {
  activeCommands?.toggleTail();
}

export function tuckStagePortalTail(): void {
  activeCommands?.tuckTail();
}
