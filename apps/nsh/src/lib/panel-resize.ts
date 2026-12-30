import { computed, signal, untracked } from "nsh";

export const panelHandleDragging = signal(false);

const transitionTrackers = new Set<() => boolean>();
const trackerVersion = signal(0);

export function registerPanelTransition(isMoving: () => boolean): void {
  transitionTrackers.add(isMoving);
  untracked(() => trackerVersion.update((v) => v + 1));
}

export const panelResizing = computed(() => {
  void trackerVersion();
  let active = panelHandleDragging();
  for (const isMoving of transitionTrackers) {
    if (isMoving()) active = true;
  }
  return active;
});
