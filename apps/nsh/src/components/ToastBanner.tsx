import {
  createMotion,
  Easing,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import {
  dismissToast,
  pauseToastDismiss,
  resumeToastDismiss,
  type ToastItem,
  toastMessage,
  toastState,
  toastRoom,
  toastTone,
} from "../lib/toast";
import { barHeight, isPhone } from "../lib/phone";
import { StatusGlassPill } from "../ui/status-glass-pill";

const TOAST_TOP = 40;
const toastTop = () => (isPhone ? barHeight() + 4 : TOAST_TOP);
const ENTER_MS = 300;
const EXIT_MS = 180;
const ENTER_OFFSET_Y = -5;
const GLOW_MS = 1200;

function activeToast(): ToastItem | null {
  const msg = toastMessage();
  if (!msg) return null;
  const state = toastState();
  if (state && state.message === msg) return state;
  return { id: -1, message: msg };
}

export function ToastBanner() {
  const initial = untracked(activeToast);
  const shown = signal<ToastItem | null>(initial);
  const motion = createMotion({
    initial: { opacity: initial ? 1 : 0, translateY: initial ? 0 : ENTER_OFFSET_Y },
  });
  const textMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const glowMotion = createMotion({ initial: { opacity: 1 } });
  const swell = () => {
    void glowMotion.play({
      duration: GLOW_MS,
      easing: Easing.bezier(0.16, 1, 0.3, 1),
      keyframes: { opacity: [0, 1] },
    });
  };
  let pillEl: ViewRef | undefined;
  let seq = 0;

  effect(() => {
    if (!shown()) toastRoom.set(0);
  });

  effect(() => {
    const next = activeToast();
    const id = ++seq;
    const prev = untracked(() => shown());
    if (next) {
      const isNew = !prev;
      const changed = !prev || prev.id !== next.id || prev.message !== next.message;
      if (changed && !isNew && !reduceMotion()) {
        pillEl?.animateLayout({ type: "spring", stiffness: 360, damping: 32, mass: 1 });
      }
      const finished = Boolean(prev?.loading) && !next.loading;
      shown.set(next);
      if (reduceMotion()) {
        motion.reset();
        textMotion.reset();
        glowMotion.reset();
        return;
      }
      if (isNew) {
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [ENTER_OFFSET_Y, 0] },
        });
        swell();
      } else if (changed) {
        void textMotion.play({
          duration: 160,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0.25, 1], translateY: [3, 0] },
        });
        if (finished || toastTone(prev!) !== toastTone(next)) swell();
      }
      return;
    }
    if (!prev) return;
    if (reduceMotion()) {
      motion.stop();
      shown.set(null);
      return;
    }
    void motion
      .play({
        duration: EXIT_MS,
        easing: Easing.linear,
        keyframes: { opacity: [1, 0], translateY: [0, 0] },
      })
      .then((res) => {
        if (id === seq && res.finished) shown.set(null);
      });
  });

  return (
    <If when={shown()}>
      {(item) => (
        <View
          onLayout={(e) => toastRoom.set(toastTop() + e.bounds.size.height)}
          style={{
            position: "absolute",
            top: toastTop(),
            alignSelf: "center",
            maxWidth: Math.min(460, windowSize().width - 24),
            ...motion.style,
          }}
        >
          <StatusGlassPill
            preset="toast"
            testID="toast-banner"
            buttonTestID="toast-banner"
            accessibilityLabel={item().message}
            tone={toastTone(item())}
            loading={item().loading}
            message={item().message}
            action={item().action}
            surfaceRef={(el) => {
              pillEl = el;
            }}
            textStyle={textMotion.style}
            glowStyle={glowMotion.style}
            onMouseEnter={pauseToastDismiss}
            onMouseLeave={resumeToastDismiss}
            onPress={() => {
              if (activeToast()) dismissToast();
            }}
          />
        </View>
      )}
    </If>
  );
}
