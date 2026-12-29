import { createMotion, Easing, effect, type JSX, reduceMotion, signal, untracked, View, type ViewRef } from "nsh";
import { hostWindow } from "../../ui/host-window";
import { dismissToast, pauseToastDismiss, resumeToastDismiss, type ToastItem, toastMessage, toastState, toastTone } from "../../lib/toast";
import { NoticePill } from "../../ui/notice-pill";
import { TOP_BAR_HEIGHT } from "../../ui/scroll-edge";
const ENTER_MS = 300;
const EXIT_MS = 160;
const ENTER_X = 18;
const EDGE = 12;
const TOOLBAR_TOP = 8;

export function NoticeCorner(props: { below?: boolean; right?: number; room?: number; children?: JSX.Element }) {
  return (
    <View
      testID="notice-corner"
      class="items-end gap-2"
      style={{
        position: "absolute",
        top: props.below ? TOP_BAR_HEIGHT + 4 : TOOLBAR_TOP,
        right: props.right ?? EDGE + hostWindow().titleBar().right,
        maxWidth: props.room ?? "100%",
        pointerEvents: "box-none",
      }}
    >
      {props.children}
    </View>
  );
}

function activeToast(): ToastItem | null {
  const msg = toastMessage();
  if (!msg) return null;
  const state = toastState();
  return state && state.message === msg ? state : { id: -1, message: msg };
}

export function ToastBanner() {
  const initial = untracked(activeToast);
  const shown = signal<ToastItem | null>(initial);
  const motion = createMotion({ initial: { opacity: initial ? 1 : 0, translateX: 0 } });
  let pill: ViewRef | undefined;
  let seq = 0;

  effect(() => {
    const next = activeToast();
    const id = ++seq;
    const prev = untracked(shown);
    if (next) {
      if (prev && prev.id !== next.id && !reduceMotion()) pill?.animateLayout({ type: "spring", stiffness: 360, damping: 32, mass: 1 });
      shown.set(next);
      if (reduceMotion()) motion.reset();
      if (reduceMotion() || prev) void motion.play({ duration: 0, keyframes: { opacity: [1, 1], translateX: [0, 0] } });
      else
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.bezier(0.16, 1, 0.3, 1),
          keyframes: { opacity: [0, 1], translateX: [ENTER_X, 0] },
        });
      return;
    }
    if (!prev) return;
    if (reduceMotion()) {
      motion.stop();
      shown.set(null);
      return;
    }
    void motion.play({ duration: EXIT_MS, easing: Easing.linear, keyframes: { opacity: [1, 0], translateX: [0, 0] } }).then((res) => {
      if (id === seq && res.finished) shown.set(null);
    });
  });

  return (
    <If when={shown()}>
      {(item) => (
        <View class="max-w-full" style={motion.style}>
          <NoticePill
            testID="toast-banner"
            tone={toastTone(item())}
            loading={item().loading}
            message={item().message}
            action={item().action}
            close={{ testID: "toast-close", onPress: dismissToast }}
            surfaceRef={(el) => {
              pill = el;
            }}
            onMouseEnter={pauseToastDismiss}
            onMouseLeave={resumeToastDismiss}
          />
        </View>
      )}
    </If>
  );
}
