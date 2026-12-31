import { createAnimatedValue, createMotion, Easing, effect, reduceMotion, signal, untracked, type ViewStyle } from "nsh";
import { PANEL_SLIDE_MS } from "../lib/animate-layout";
import { registerPanelTransition } from "../lib/panel-resize";
import { rightExpanded, rightOpen, sidebarOpen } from "../store/app-store";

export { PANEL_SLIDE_MS };
const COMING_IN = Easing.bezier(0.165, 0.84, 0.44, 1);
const GOING_OUT = Easing.bezier(0.77, 0, 0.175, 1);
const FADE_FROM = 0.45;
const FADE_TO = 0.65;

interface PanelSlideOptions {
  onSettledClosed?: () => void;
  canAnimate?: () => boolean;
}

function createPanelSlide(open: () => boolean, opts?: PanelSlideOptions) {
  const onSettledClosed = opts?.onSettledClosed;
  const canAnimate = opts?.canAnimate;
  const shown = createAnimatedValue(untracked(open) ? 1 : 0);
  const elapsed = createAnimatedValue(1);
  const settled = signal(untracked(open));
  const mounted = () => open() || settled();
  const moving = () => open() !== settled();
  const arriving = () => open() && !settled();
  const leaving = () => !open() && settled();
  let target = untracked(open);
  let turn = 0;

  const follow = () =>
    effect(() => {
      const next = open();
      if (next === target) return;
      target = next;
      const mine = ++turn;
      if (reduceMotion() || (canAnimate && !canAnimate())) {
        shown.set(next ? 1 : 0);
        if (untracked(settled) !== next) {
          queueMicrotask(() => {
            if (mine === turn) {
              settled.set(next);
              if (!next) onSettledClosed?.();
            }
          });
        }
        return;
      }
      if (untracked(settled) === next) queueMicrotask(() => { if (mine === turn) settled.set(!next); });
      elapsed.set(0);
      void elapsed.timing(1, { duration: PANEL_SLIDE_MS, easing: Easing.linear });
      void shown.timing(next ? 1 : 0, { duration: PANEL_SLIDE_MS, easing: next ? COMING_IN : GOING_OUT }).then(() => {
        if (mine === turn) {
          settled.set(next);
          if (!next) onSettledClosed?.();
        }
      });
    });

  const STATIC_OPEN_STYLE: ViewStyle = {};
  const slide = (hiddenX: number, shownX: number): ViewStyle => {
    if (!moving() && open() && shownX === 0) return STATIC_OPEN_STYLE;
    return {
      transform: [{ translateX: shown.interpolate({ inputRange: [0, 1], outputRange: [hiddenX, shownX] }) }],
    };
  };
  const curtainCover = (delta: number): ViewStyle => {
    if (!moving()) return STATIC_OPEN_STYLE;
    return {
      overflow: "hidden",
      transform: [{ translateX: shown.interpolate({ inputRange: [0, 1], outputRange: [delta, 0] }) }],
    };
  };
  const curtainHold = (delta: number): ViewStyle => {
    if (!moving()) return STATIC_OPEN_STYLE;
    return {
      transform: [{ translateX: shown.interpolate({ inputRange: [0, 1], outputRange: [-delta, 0] }) }],
    };
  };

  return {
    shown,
    mounted,
    moving,
    arriving,
    leaving,
    follow,
    panel: (offstageX: number) => slide(offstageX, 0),
    rider: (closedToOpenX: number) => (open() ? slide(-closedToOpenX, 0) : slide(0, closedToOpenX)),
    curtainCover,
    curtainHold,
    fade: () => (open() ? 1 : elapsed.interpolate({ inputRange: [0, FADE_FROM, FADE_TO, 1], outputRange: [1, 1, 0, 0] })),
  };
}

export function createSlideFadeMotion() {
  return createMotion({ initial: { opacity: 1, translateX: 0 } });
}

export const DOCK_TRANSITION_MS = 280;

export function createDockTransition() {
  const progress = createAnimatedValue(1);
  const fromLift = signal(0);
  const moving = signal(false);
  const startLeaving = signal(false);
  let turn = 0;

  const reset = () => {
    turn += 1;
    if (untracked(moving)) moving.set(false);
    if (untracked(startLeaving)) startLeaving.set(false);
    progress.set(1);
  };

  const dockFrom = (liftPx: number) => {
    if (liftPx <= 0 || reduceMotion()) {
      reset();
      return;
    }
    const mine = ++turn;
    fromLift.set(liftPx);
    moving.set(true);
    startLeaving.set(true);
    progress.set(0);
    void progress.timing(1, { duration: DOCK_TRANSITION_MS, easing: COMING_IN }).then(() => {
      if (mine === turn) {
        moving.set(false);
        startLeaving.set(false);
      }
    });
  };

  const REST_STYLE: ViewStyle = {};
  return {
    startLeaving,
    dockFrom,
    reset,
    dockStyle: (): ViewStyle =>
      moving()
        ? {
            opacity: progress.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0.88, 0.98, 1] }),
            transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [-fromLift(), 0] }) }],
          }
        : REST_STYLE,
    startStyle: (): ViewStyle =>
      startLeaving()
        ? {
            opacity: progress.interpolate({ inputRange: [0, 0.3, 1], outputRange: [1, 0, 0] }),
            transform: [{ translateY: progress.interpolate({ inputRange: [0, 0.3, 1], outputRange: [0, -12, -12] }) }],
            pointerEvents: "none",
          }
        : REST_STYLE,
  };
}

export const sidebarSlide = createPanelSlide(sidebarOpen);
export const rightSlide = createPanelSlide(rightOpen, {
  onSettledClosed: () => {
    if (untracked(rightExpanded)) rightExpanded.set(false);
  },
});
export const rightExpandSlide = createPanelSlide(rightExpanded, {
  canAnimate: () => untracked(rightOpen),
});
registerPanelTransition(sidebarSlide.moving);
registerPanelTransition(rightSlide.moving);
registerPanelTransition(rightExpandSlide.moving);
export type PanelSlide = typeof rightSlide;
