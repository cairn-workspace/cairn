import {
  createMotion,
  Easing,
  effect,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { Button } from "nsh/base";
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
import { FloatingSurface } from "../ui/floating-primitives";
import { Spinner } from "../ui/loading";
import { SURFACE_PRESETS, toastSweep, toastTint } from "../ui/surface-tokens";
import { MacButton, StatusDot } from "../ui/primitives";

const ENTER_MS = 240;
const EXIT_MS = 180;
const ENTER_OFFSET_Y = -8;
const SWEEP_MS = 1400;
const SWEEP_WIDTH = 180;

const DOT: Record<ToastTone, "running" | "neutral" | "waiting" | "error"> = { ok: "running", info: "neutral", warn: "waiting", error: "error" };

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
  const sweepMotion = createMotion({ initial: { translateX: -SWEEP_WIDTH - 20, rotate: 14 } });
  const width = signal(0);
  const sweep = () => {
    if (reduceMotion()) return;
    void sweepMotion.play({
      duration: SWEEP_MS,
      delay: 80,
      easing: Easing.inOut(Easing.sin),
      keyframes: { translateX: [-SWEEP_WIDTH - 20, Math.max(untracked(width), 200) + 20], rotate: [14, 14] },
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
        return;
      }
      if (isNew) {
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [ENTER_OFFSET_Y, 0] },
        });
        sweep();
      } else if (changed) {
        void textMotion.play({
          duration: 160,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0.25, 1], translateY: [3, 0] },
        });
        if (finished) sweep();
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
          <FloatingSurface
            preset="toast"
            onLayout={(e) => width.set(e.bounds.size.width)}
            surfaceRef={(el) => {
              pillEl = el;
            }}
            class={`min-h-[42px] flex-row items-center gap-2.5 py-1.5 pl-4 ${item().action ? "pr-2" : "pr-5"}`}
          >
            <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none", ...toastTint(TINT[toastTone(item())]) }} />
            <Button
              testID="toast-banner"
              accessibilityLabel={item().message}
              onMouseEnter={pauseToastDismiss}
              onMouseLeave={resumeToastDismiss}
              onPress={() => {
                if (activeToast()) dismissToast();
              }}
              class="min-h-[28px] min-w-0 shrink flex-row items-center gap-2.5"
            >
              <If when={item().loading}>
                <Spinner size={12} />
              </If>
              <If when={!item().loading}>
                <StatusDot tone={DOT[toastTone(item())]} size={6} />
              </If>
              <View style={textMotion.style} class="min-w-0 shrink">
                <Text class="min-w-0 shrink text-[13.5px] leading-[19px] text-foreground" style={{ numberOfLines: 3 }}>
                  {item().message}
                </Text>
              </View>
            </Button>
            <If when={item().action}>
              {(action) => <MacButton testID={action().testID} label={action().label} onPress={action().onPress} />}
            </If>
          </FloatingSurface>
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden", borderRadius: SURFACE_PRESETS.toast.borderRadius, pointerEvents: "none" }}>
            <View style={{ position: "absolute", top: -30, bottom: -30, left: 0, width: SWEEP_WIDTH, ...toastSweep(TINT[toastTone(item())]), ...sweepMotion.style }} />
          </View>
        </View>
      )}
    </If>
  );
}
