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
import {
  dismissToast,
  pauseToastDismiss,
  resumeToastDismiss,
  type ToastItem,
  toastMessage,
  toastState,
  toastTone,
} from "../lib/toast";
import { LuminousPill } from "../ui/luminous-pill";

const ENTER_MS = 240;
const EXIT_MS = 220;
const ENTER_OFFSET_Y = -8;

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
  const sweepKey = signal(0);
  const motion = createMotion({
    initial: { opacity: initial ? 1 : 0, translateY: initial ? 0 : ENTER_OFFSET_Y, scale: 1 },
  });
  const textMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let pillEl: ViewRef | undefined;
  let seq = 0;

  effect(() => {
    const next = activeToast();
    const id = ++seq;
    const prev = untracked(() => shown());
    if (next) {
      const wasLoading = Boolean(prev?.loading);
      const isNew = !prev;
      const changed = !prev || prev.id !== next.id || prev.message !== next.message;
      if (changed && !isNew && !reduceMotion()) {
        pillEl?.animateLayout({ type: "spring", stiffness: 360, damping: 32, mass: 1 });
      }
      shown.set(next);
      if (reduceMotion()) {
        motion.reset();
        textMotion.reset();
        return;
      }
      if (isNew) {
        sweepKey.update((k) => k + 1);
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [ENTER_OFFSET_Y, 0], scale: [1, 1] },
        });
      } else if (changed) {
        if (wasLoading && !next.loading) sweepKey.update((k) => k + 1);
        void motion.play({
          duration: 180,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [1, 1], translateY: [0, 0], scale: [1, 0.985, 1] },
        });
        void textMotion.play({
          duration: 160,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0.25, 1], translateY: [3, 0] },
        });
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
        keyframes: { opacity: [1, 0], translateY: [0, 0], scale: [1, 1] },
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
          <LuminousPill
            pillRef={(el) => {
              pillEl = el;
            }}
            testID="toast-banner"
            tone={toastTone(item())}
            loading={item().loading}
            sweepKey={sweepKey()}
            action={item().action}
            accessibilityLabel={item().message}
            onMouseEnter={pauseToastDismiss}
            onMouseLeave={resumeToastDismiss}
            onPress={() => {
              if (activeToast()) dismissToast();
            }}
          >
            <View style={textMotion.style} class="min-w-0 shrink">
              <Text class="min-w-0 shrink text-[14.5px] leading-[20px] font-medium text-foreground" style={{ numberOfLines: 3 }}>
                {item().message}
              </Text>
            </View>
          </LuminousPill>
        </View>
      )}
    </If>
  );
}
