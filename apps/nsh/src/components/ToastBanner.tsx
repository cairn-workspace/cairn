import {
  createMotion,
  Easing,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import {
  dismissToast,
  pauseToastDismiss,
  resumeToastDismiss,
  type ToastItem,
  toastMessage,
  toastState,
  type ToastTone,
  toastTone,
} from "../lib/toast";
import { StatusGlassPill, type StatusPillTone } from "../ui/status-glass-pill";
import { toastGlassBloom } from "../ui/surface-tokens";

const ENTER_MS = 240;
const EXIT_MS = 180;
const ENTER_OFFSET_Y = -8;
const BLOOM_MS = 900;

const DOT: Record<ToastTone, StatusPillTone> = { ok: "running", info: "neutral", warn: "waiting", error: "error" };

const TINT: Record<ToastTone, string> = { ok: "#0f766e", info: "#64748b", warn: "#c2570c", error: "#c81e1e" };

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
  const bloomMotion = createMotion({ initial: { opacity: 0 } });
  const pulseGlass = () => {
    if (reduceMotion()) return;
    void bloomMotion.play({
      duration: BLOOM_MS,
      delay: 40,
      easing: Easing.inOut(Easing.sin),
      keyframes: { opacity: [0, 0.9, 0.35, 0] },
    });
  };
  let pillEl: ViewRef | undefined;
  let seq = 0;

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
        bloomMotion.reset();
        return;
      }
      if (isNew) {
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [ENTER_OFFSET_Y, 0] },
        });
        pulseGlass();
      } else if (changed) {
        void textMotion.play({
          duration: 160,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0.25, 1], translateY: [3, 0] },
        });
        if (finished) pulseGlass();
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
          style={{
            position: "absolute",
            top: 14,
            alignSelf: "center",
            maxWidth: 460,
            ...motion.style,
          }}
        >
          <StatusGlassPill
            preset="toast"
            testID="toast-banner"
            buttonTestID="toast-banner"
            accessibilityLabel={item().message}
            tone={DOT[toastTone(item())]}
            tintColor={TINT[toastTone(item())]}
            loading={item().loading}
            message={item().message}
            action={item().action}
            surfaceRef={(el) => {
              pillEl = el;
            }}
            textStyle={textMotion.style}
            bloomStyle={[toastGlassBloom(TINT[toastTone(item())]), bloomMotion.style]}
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
