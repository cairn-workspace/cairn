import { computed, signal, untracked } from "nsh";
import type { ActiveView, RightPanelTabKind } from "../api/types";
import type { StageScrollSignal } from "./output-preview";

export const STAGE_SCROLL_RETRACT_PX = 14;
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
  expandOnHover: boolean;
  canScroll: boolean;
  attachmentId: string | null;
  todoId: string | null;
}

/** What keeps an open dock open. What the Coordinator does, or what is already written, is not here: the pill shows it. */
export interface StagePinGuards {
  inputFocused: boolean;
  popoverOpen: boolean;
  hoveringDock: boolean;
  tailOpen: boolean;
  annotating: boolean;
}

export interface StagePortalState {
  dock: StageDockMode;
  tailOpen: boolean;
  unreadReply: boolean;
  userCollapsed: boolean;
}

/** Only the owner opens the dock: hover, press, swipe, shortcut, or something they put in the message. */
export type StagePortalAction =
  | { type: "scroll"; deltaY: number }
  | { type: "hover-enter" }
  | { type: "hover-leave" }
  | { type: "expand-and-focus" }
  | { type: "swipe-collapse" }
  | { type: "swipe-expand" }
  | { type: "owner-added-content" }
  | { type: "incoming-reply" }
  | { type: "toggle-tail" }
  | { type: "open-tail" }
  | { type: "close-tail" }
  | { type: "canvas-press" }
  | { type: "retract" };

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

const COMPACT_PANEL_KINDS = new Set<RightPanelTabKind>(["computer-live", "browser"]);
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
  return Object.values(guards).some(Boolean);
}

export function createInitialStagePortalState(): StagePortalState {
  return { dock: "compact", tailOpen: false, unreadReply: false, userCollapsed: false };
}

export function reduceStagePortal(
  state: StagePortalState,
  action: StagePortalAction,
  guards: StagePinGuards,
): StagePortalState {
  const pinned = hasStagePinGuard(guards);
  const open = (): StagePortalState => ({ ...state, dock: "full", userCollapsed: false });
  const close = (): StagePortalState => ({ ...state, dock: "compact", tailOpen: false });
  switch (action.type) {
    case "swipe-collapse":
      return { ...close(), userCollapsed: true };
    case "swipe-expand":
    case "expand-and-focus":
    case "owner-added-content":
      return open();
    case "hover-enter":
      return state.userCollapsed ? state : open();
    case "hover-leave":
    case "retract":
      return pinned ? state : close();
    case "incoming-reply":
      return { ...state, unreadReply: !state.tailOpen };
    case "toggle-tail":
      return state.tailOpen ? { ...state, tailOpen: false } : { ...open(), tailOpen: true, unreadReply: false };
    case "open-tail":
      return { ...open(), tailOpen: true, unreadReply: false };
    case "close-tail":
      return { ...state, tailOpen: false };
    case "canvas-press":
      return guards.popoverOpen ? state : { ...state, tailOpen: false };
    case "scroll":
      if (action.deltaY <= STAGE_SCROLL_RETRACT_PX) return state;
      if (!pinned) return close();
      return guards.popoverOpen ? state : { ...state, tailOpen: false };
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

export type StageHoverZone = "dock" | "question";

export interface StageHoverTracker {
  enter: (zone: StageHoverZone) => void;
  leave: (zone: StageHoverZone) => void;
  drop: (zone: StageHoverZone) => void;
  cancelLeave: () => void;
  reset: () => void;
  isHovered: () => boolean;
}

export function createStageHoverTracker(options: {
  delayMs: number;
  onEnter: () => void;
  onLeave: () => void;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (id: ReturnType<typeof setTimeout>) => void;
}): StageHoverTracker {
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((id) => clearTimeout(id));
  const activeZones = new Set<StageHoverZone>();
  let hovered = false;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;

  const clearLeave = () => {
    if (leaveTimer !== undefined) {
      cancel(leaveTimer);
      leaveTimer = undefined;
    }
  };

  const scheduleLeaveIfIdle = () => {
    if (activeZones.size > 0 || !hovered) return;
    clearLeave();
    leaveTimer = schedule(() => {
      leaveTimer = undefined;
      if (activeZones.size > 0 || !hovered) return;
      hovered = false;
      options.onLeave();
    }, options.delayMs);
  };

  return {
    enter: (zone) => {
      clearLeave();
      activeZones.add(zone);
      hovered = true;
      options.onEnter();
    },
    leave: (zone) => {
      activeZones.delete(zone);
      scheduleLeaveIfIdle();
    },
    drop: (zone) => {
      if (!activeZones.delete(zone)) return;
      scheduleLeaveIfIdle();
    },
    cancelLeave: () => {
      clearLeave();
    },
    reset: () => {
      clearLeave();
      activeZones.clear();
      hovered = false;
    },
    isHovered: () => hovered,
  };
}

export function tuckStagePortalTail(): void {
  activeCommands?.tuckTail();
}
