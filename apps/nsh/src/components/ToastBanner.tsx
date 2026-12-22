import { Animated, createMotion, Easing, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import { toastMessage } from "../lib/toast";
import { LuminousPill, type LuminousPillTone } from "../ui/luminous-pill";

const ENTER_MS = 240;
const EXIT_MS = 220;
const ENTER_OFFSET_Y = -8;

function toastTone(text: string): LuminousPillTone {
  if (/失败|出错|错误|拒绝|无法|未保存/.test(text)) return "error";
  if (/离线|用完|超过|请先|请等待|暂|尚未|别处/.test(text)) return "warn";
  if (/已|通过|完成|成功|Copied|copied/.test(text)) return "ok";
  return "info";
}

export function ToastBanner() {
  const initial = untracked(() => toastMessage());
  const shown = signal<string | null>(initial);
  const motion = createMotion({
    initial: { opacity: initial ? 1 : 0, translateY: initial ? 0 : ENTER_OFFSET_Y },
  });
  let seq = 0;

  effect(() => {
    const next = toastMessage();
    const id = ++seq;
    const prev = untracked(() => shown());
    if (next) {
      shown.set(next);
      if (reduceMotion()) {
        motion.reset();
        return;
      }
      if (!prev) {
        void motion.play({
          duration: ENTER_MS,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [ENTER_OFFSET_Y, 0] },
        });
      } else {
        motion.stop();
        void Animated.parallel([
          Animated.timing(motion.opacity, { toValue: 1, duration: 120, easing: Easing.out(Easing.cubic) }),
          Animated.timing(motion.translateY, { toValue: 0, duration: 120, easing: Easing.out(Easing.cubic) }),
        ]).start();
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
      {(text) => (
        <View
          style={{
            position: "absolute",
            top: 14,
            alignSelf: "center",
            maxWidth: 440,
            pointerEvents: toastMessage() ? "auto" : "none",
            ...motion.style,
          }}
        >
          <LuminousPill
            testID="toast-banner"
            tone={toastTone(text())}
            accessibilityLabel={text()}
            onPress={() => toastMessage.set(null)}
          >
            <Text class="min-w-0 shrink text-[14.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {text()}
            </Text>
          </LuminousPill>
        </View>
      )}
    </If>
  );
}
