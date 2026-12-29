import type { ActiveView, CairnTodo, RightPanelTab, RightPanelTabKind } from "../api/types";
import type { NoteTarget } from "../store/app-store/artifact-notes";

export type StagePortalMode = "idle" | "compose" | "peek";
export type StagePortalTargetKind = "coordinator" | "worker";
export type StageSurfaceKind =
  | "output-preview"
  | "app"
  | "media"
  | "computer-live"
  | "browser"
  | "mobile-live"
  | "other";

export interface StageContext {
  readonly surface: StageSurfaceKind;
  readonly key: string;
  readonly label: string;
  readonly fileName: string | null;
  readonly workerTodoId: string | null;
  readonly workerTitle: string | null;
  readonly attachmentId: string | null;
}

export interface StageEligibilityInput {
  readonly isPhone: boolean;
  readonly inWorkspace: boolean;
  readonly rightOpen: boolean;
  readonly rightExpanded: boolean;
  readonly activeRightTabKind: RightPanelTabKind | null;
  readonly mediaViewerOpen: boolean;
}

export interface StageContextInput {
  readonly rightOpen: boolean;
  readonly rightExpanded: boolean;
  readonly activeTab: RightPanelTab | null;
  readonly mediaViewer: {
    readonly items: readonly { readonly attachmentId: string; readonly label: string }[];
    readonly index: number;
  } | null;
  readonly activeView: ActiveView;
  readonly todos: readonly Pick<CairnTodo, "id" | "title">[];
  readonly noteTargetOf?: (attachmentId: string) => Pick<NoteTarget, "fileName" | "seq"> | null;
}

export interface StageEscapeInput {
  readonly editingNote: boolean;
  readonly annotating: boolean;
  readonly stageActive: boolean;
  readonly portalMode: StagePortalMode;
}

export type StageEscapeAction =
  | "close-inline-note"
  | "exit-annotate"
  | "collapse-peek"
  | "collapse-compose"
  | "passthrough";

export interface StageEscapeResult {
  readonly action: StageEscapeAction;
  readonly nextMode: StagePortalMode;
}

const SELF_COMPOSING_RIGHT_TABS: ReadonlySet<RightPanelTabKind> = new Set([
  "task-thread",
  "side-chat",
]);

export function isStagePortalEligible(input: StageEligibilityInput): boolean {
  if (input.isPhone || !input.inWorkspace) return false;
  if (input.mediaViewerOpen) return true;
  if (!input.rightOpen || !input.rightExpanded) return false;
  if (input.activeRightTabKind && SELF_COMPOSING_RIGHT_TABS.has(input.activeRightTabKind)) {
    return false;
  }
  return true;
}

function resolveWorkerBinding(
  tabTodoId: string | undefined,
  activeView: ActiveView,
  todos: readonly Pick<CairnTodo, "id" | "title">[],
): { id: string; title: string } | null {
  const candidateId = tabTodoId ?? (activeView.kind === "worker" ? activeView.todoId : null);
  if (!candidateId) return null;
  const todo = todos.find((item) => item.id === candidateId);
  if (!todo) return null;
  return { id: todo.id, title: todo.title };
}

export function deriveStageContext(input: StageContextInput): StageContext | null {
  if (input.mediaViewer) {
    const item = input.mediaViewer.items[input.mediaViewer.index];
    if (!item) return null;
    const worker = resolveWorkerBinding(undefined, input.activeView, input.todos);
    const count = input.mediaViewer.items.length;
    const suffix = count > 1 ? ` · ${input.mediaViewer.index + 1} / ${count}` : "";
    return {
      surface: "media",
      key: `media:${item.attachmentId}`,
      label: `${item.label}${suffix}`,
      fileName: item.label,
      workerTodoId: worker?.id ?? null,
      workerTitle: worker?.title ?? null,
      attachmentId: item.attachmentId,
    };
  }

  if (!input.rightOpen || !input.rightExpanded || !input.activeTab) return null;
  const tab = input.activeTab;
  if (SELF_COMPOSING_RIGHT_TABS.has(tab.kind)) return null;

  const worker = resolveWorkerBinding(tab.todoId, input.activeView, input.todos);

  if (tab.kind === "output-preview" && tab.outputItem) {
    const attachmentId = tab.outputItem.artifact.attachmentId;
    const target = input.noteTargetOf?.(attachmentId) ?? null;
    const fileName = target?.fileName ?? tab.outputItem.artifact.fileName ?? tab.title;
    const seq = target?.seq ?? tab.outputItem.artifact.seq ?? 0;
    const versionSuffix = seq > 0 ? ` · v${seq}` : "";
    return {
      surface: "output-preview",
      key: `output:${attachmentId}`,
      label: `${fileName}${versionSuffix}`,
      fileName,
      workerTodoId: worker?.id ?? null,
      workerTitle: worker?.title ?? null,
      attachmentId,
    };
  }

  if (tab.kind === "app") {
    return {
      surface: "app",
      key: `app:${tab.todoId ?? tab.id}`,
      label: tab.title,
      fileName: tab.title,
      workerTodoId: worker?.id ?? null,
      workerTitle: worker?.title ?? null,
      attachmentId: null,
    };
  }

  const surface: StageSurfaceKind =
    tab.kind === "computer-live" || tab.kind === "browser" || tab.kind === "mobile-live"
      ? tab.kind
      : "other";

  return {
    surface,
    key: `tab:${tab.id}`,
    label: tab.title,
    fileName: null,
    workerTodoId: worker?.id ?? null,
    workerTitle: worker?.title ?? null,
    attachmentId: null,
  };
}

export function resolveStagePortalTarget(
  requested: StagePortalTargetKind,
  workerTodoId: string | null,
): StagePortalTargetKind {
  return requested === "worker" && workerTodoId !== null ? "worker" : "coordinator";
}

export function draftScopeForStageTarget(
  target: StagePortalTargetKind,
  workerTodoId: string | null,
): string {
  return resolveStagePortalTarget(target, workerTodoId) === "worker" && workerTodoId
    ? `todo:${workerTodoId}`
    : "chief";
}

export function shouldShowStandaloneAnnotateHint(input: {
  readonly stageActive: boolean;
  readonly annotating: boolean;
  readonly editingNote: boolean;
}): boolean {
  return input.annotating && !input.editingNote && !input.stageActive;
}

export function reduceStagePortalEscape(input: StageEscapeInput): StageEscapeResult {
  if (input.editingNote) {
    return { action: "close-inline-note", nextMode: input.portalMode };
  }
  if (input.annotating) {
    return { action: "exit-annotate", nextMode: input.portalMode };
  }
  if (input.stageActive && input.portalMode === "peek") {
    return { action: "collapse-peek", nextMode: "compose" };
  }
  if (input.stageActive && input.portalMode === "compose") {
    return { action: "collapse-compose", nextMode: "idle" };
  }
  return { action: "passthrough", nextMode: input.portalMode };
}

export function applyStageContextToBody(
  body: string,
  context: StageContext | null,
  opts: {
    readonly dismissed: boolean;
    readonly hasNoteForCurrentFile: boolean;
  },
): string {
  const trimmed = body.trim();
  if (!context || opts.dismissed || opts.hasNoteForCurrentFile) return trimmed;
  if (!trimmed) return "";
  return `> ${context.label}\n\n${trimmed}`;
}
