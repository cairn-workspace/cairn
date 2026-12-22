import {
  Animated,
  cleanup,
  createMotion,
  Easing,
  effect,
  type JSX,
  reduceMotion,
  type StyleProp,
  Text,
  View,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { Button } from "nsh/base";
import { LUMINOUS_PILL_STYLE, LUMINOUS_PILL_TONES, surfaceShellClass } from "./surface-tokens";

export type LuminousPillTone = keyof typeof LUMINOUS_PILL_TONES;

export interface LuminousPillAction {
  label: string;
  testID?: string;
  onPress: () => void;
}

export function LuminousPill(props: {
  tone: LuminousPillTone;
  testID?: string;
  accessibilityLabel?: string;
  loading?: boolean;
  sweepKey?: number;
  pillRef?: (ref: ViewRef) => void;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  class?: string;
  action?: LuminousPillAction;
  children?: JSX.Element;
}) {
  const palette = () => LUMINOUS_PILL_TONES[props.tone];
  const sweepMotion = createMotion({ initial: { opacity: 0, translateX: 0 } });
  const breath = createMotion({ initial: { opacity: 1, scale: 1 } });

  effect(() => {
    const key = props.sweepKey ?? 0;
    if (key < 0 || reduceMotion()) return;
    void sweepMotion.play({
      duration: 620,
      easing: Easing.out(Easing.cubic),
      keyframes: {
        translateX: [0, 500],
        opacity: [0, 1, 0],
      },
    });
  });

  effect(() => {
    const active = Boolean(props.loading);
    if (!active || reduceMotion()) {
      breath.reset();
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.parallel([
          Animated.timing(breath.scale, { toValue: 1.55, duration: 950, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(breath.opacity, { toValue: 0.42, duration: 950, easing: Easing.inOut(Easing.sin) }),
        ]),
        Animated.parallel([
          Animated.timing(breath.scale, { toValue: 0.92, duration: 950, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(breath.opacity, { toValue: 1, duration: 950, easing: Easing.inOut(Easing.sin) }),
        ]),
      ]),
    );
    void loop.start();
    cleanup(() => {
      loop.stop();
      breath.reset();
    });
  });

  const dot = () => (
    <View
      style={{
        width: 5,
        height: 5,
        borderRadius: 999,
        backgroundColor: palette().dot,
        opacity: breath.opacity,
      }}
      class="shrink-0"
    />
  );

  return (
    <View
      ref={props.pillRef}
      testID={props.onPress ? undefined : props.testID}
      accessibilityLabel={props.onPress ? undefined : props.accessibilityLabel}
      style={[
        LUMINOUS_PILL_STYLE,
        { backgroundImage: palette().bg, height: 45 },
        props.style,
      ]}
      class={`flex-row items-center gap-3 pl-[18px] ${props.action ? "pr-[7px]" : "pr-[22px]"} ${palette().border} ${surfaceShellClass("toast")} ${props.class ?? ""}`}
    >
      <View
        style={{
          position: "absolute",
          top: -20,
          left: 34,
          right: 34,
          height: 30,
          borderRadius: 999,
          backgroundColor: palette().topGlow,
          filter: "blur(13px)",
          pointerEvents: "none",
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 6,
          top: 8,
          width: 28,
          height: 28,
          borderRadius: 14,
          backgroundColor: palette().dotHalo,
          filter: "blur(9px)",
          pointerEvents: "none",
          ...breath.style,
        }}
      />
      <View
        style={{
          position: "absolute",
          top: -12,
          left: -140,
          width: 130,
          height: 70,
          borderRadius: 999,
          backgroundColor: "#ffffffc0",
          filter: "blur(11px)",
          pointerEvents: "none",
          ...sweepMotion.style,
        }}
      />
      <If when={props.onPress}>
        {(press) => (
          <Button
            testID={props.testID}
            accessibilityLabel={props.accessibilityLabel}
            onPress={press()}
            class="min-w-0 flex-1 flex-row items-center gap-[13px]"
          >
            {dot()}
            {props.children}
          </Button>
        )}
      </If>
      <If when={!props.onPress}>
        <View class="min-w-0 flex-1 flex-row items-center gap-[13px]">
          {dot()}
          {props.children}
        </View>
      </If>
      <If when={props.action}>
        {(act) => (
          <Button
            testID={act().testID}
            onPress={act().onPress}
            style={{ height: 31, borderRadius: 8, borderCurve: "continuous" }}
            class="shrink-0 items-center justify-center bg-foreground/[0.045] px-2.5 hover:bg-foreground/[0.085] active:bg-foreground/[0.13]"
          >
            <Text class="text-[13px] font-medium text-foreground">{act().label}</Text>
          </Button>
        )}
      </If>
    </View>
  );
}
