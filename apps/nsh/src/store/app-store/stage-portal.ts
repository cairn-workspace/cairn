import { batch, signal } from "nsh";
import {
  deriveStageContext,
  isStagePortalEligible,
  resolveStagePortalTarget,
  type StageContext,
  type StagePortalMode,
  type StagePortalTargetKind,
} from "../../lib/stage-portal";
import { isPhone } from "../../lib/phone";
import { noteTargetOf } from "./artifact-notes";
import { activeRightTabObj, mediaViewer } from "./panels";
import { activeTodos, activeView, needsPairing, onboardingOpen, rightExpanded, rightOpen } from "./state";

export const stagePortalMode = signal<StagePortalMode>("idle");
export const stagePortalTargetChoice = signal<StagePortalTargetKind>("coordinator");
export const stagePortalContextDismissedKey = signal<string | null>(null);
export const stagePortalFocusTick = signal(0);

export interface StagePortalQueryOpts {
  readonly isPhone?: boolean;
}

export function stagePortalActive(opts?: StagePortalQueryOpts): boolean {
  const tab = activeRightTabObj();
  return isStagePortalEligible({
    isPhone: opts?.isPhone ?? isPhone,
    inWorkspace: !needsPairing() && !onboardingOpen(),
    rightOpen: rightOpen(),
    rightExpanded: rightExpanded(),
    activeRightTabKind: tab?.kind ?? null,
    mediaViewerOpen: Boolean(mediaViewer()),
  });
}

export function activeStageContext(opts?: StagePortalQueryOpts): StageContext | null {
  if (!stagePortalActive(opts)) return null;
  const viewer = mediaViewer();
  return deriveStageContext({
    rightOpen: rightOpen(),
    rightExpanded: rightExpanded(),
    activeTab: activeRightTabObj(),
    mediaViewer: viewer
      ? {
          index: viewer.index,
          items: viewer.items.map((item) => ({
            attachmentId: item.attachmentId,
            label: item.label,
          })),
        }
      : null,
    activeView: activeView(),
    todos: activeTodos(),
    noteTargetOf,
  });
}

export function resolvedStagePortalTarget(opts?: StagePortalQueryOpts): StagePortalTargetKind {
  const ctx = activeStageContext(opts);
  return resolveStagePortalTarget(stagePortalTargetChoice(), ctx?.workerTodoId ?? null);
}

export function openStagePortalCompose(opts?: StagePortalQueryOpts): void {
  if (!stagePortalActive(opts)) return;
  batch(() => {
    if (stagePortalMode() === "idle") stagePortalMode.set("compose");
    stagePortalFocusTick.update((n) => n + 1);
  });
}

export function toggleStagePortalPeek(opts?: StagePortalQueryOpts): void {
  if (!stagePortalActive(opts)) return;
  batch(() => {
    const next: StagePortalMode = stagePortalMode() === "peek" ? "compose" : "peek";
    stagePortalMode.set(next);
    stagePortalFocusTick.update((n) => n + 1);
  });
}

export function collapseStagePortal(): void {
  if (stagePortalMode() !== "idle") stagePortalMode.set("idle");
}

export function setStagePortalTarget(target: StagePortalTargetKind, opts?: StagePortalQueryOpts): void {
  const ctx = activeStageContext(opts);
  stagePortalTargetChoice.set(resolveStagePortalTarget(target, ctx?.workerTodoId ?? null));
}

export function dismissStageContext(key: string): void {
  stagePortalContextDismissedKey.set(key);
}

export function restoreStageContext(): void {
  stagePortalContextDismissedKey.set(null);
}

export function resetStagePortalState(): void {
  batch(() => {
    stagePortalMode.set("idle");
    stagePortalTargetChoice.set("coordinator");
    stagePortalContextDismissedKey.set(null);
  });
}
