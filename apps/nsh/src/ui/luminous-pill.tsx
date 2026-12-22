import {
  Animated,
  cleanup,
  createMotion,
  Easing,
  effect,
  type JSX,
  reduceMotion,
  signal,
  type StyleProp,
  Text,
  View,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { Button } from "nsh/base";
import {
  LUMINOUS_PILL_ACTION_ACTIVE_STYLE,
  LUMINOUS_PILL_ACTION_HOVER_STYLE,
  LUMINOUS_PILL_ACTION_STYLE,
  LUMINOUS_PILL_HOVER_STYLE,
  LUMINOUS_PILL_STYLE,
  LUMINOUS_PILL_TONES,
  surfaceShellClass,
} from "./surface-tokens";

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
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  style?: StyleProp<ViewStyle>;
  class?: string;
  action?: LuminousPillAction;
  children?: JSX.Element;
}) {
  const palette = () => LUMINOUS_PILL_TONES[props.tone];
  const hovered = signal(false);
  const sweepMotion = createMotion({ initial: { opacity: 0, translateX: 0, rotate: 16 } });
  const glowBreath = createMotion({ initial: { opacity: 0.78, scaleX: 1, scaleY: 1 } });
  const dotBreath = createMotion({ initial: { opacity: 1, scale: 1 } });
  const hoverMotion = createMotion({ initial: { translateY: 0 } });
  const hoverSheen = createMotion({ initial: { opacity: 0 } });
  const actionMotion = createMotion({ initial: { opacity: 1, translateX: 0, scale: 1 } });
  let hadAction = Boolean(props.action);

  effect(() => {
    const isHovered = hovered();
    if (reduceMotion()) {
      hoverMotion.reset();
      hoverSheen.opacity.set(isHovered ? 1 : 0);
      return;
    }
    void hoverMotion.play({
      spring: { stiffness: 420, damping: 32, mass: 1 },
      keyframes: { translateY: [isHovered ? -1.5 : 0] },
    });
    void hoverSheen.play({
      duration: 160,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [isHovered ? 1 : 0] },
    });
  });

  effect(() => {
    const key = props.sweepKey ?? 0;
    if (key < 0 || reduceMotion()) return;
    void sweepMotion.play({
      duration: 680,
      easing: Easing.out(Easing.cubic),
      keyframes: {
        translateX: [0, 560],
        opacity: [0, 0.9, 0],
        rotate: [16, 16],
      },
    });
  });

  effect(() => {
    const active = Boolean(props.loading);
    if (reduceMotion()) {
      glowBreath.reset();
      dotBreath.reset();
      return;
    }
    const loop = active
      ? Animated.loop(
          Animated.sequence([
            Animated.parallel([
              Animated.timing(glowBreath.opacity, { toValue: 1, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleX, { toValue: 1.14, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleY, { toValue: 1.32, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.opacity, { toValue: 0.38, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.scale, { toValue: 1.85, duration: 760, easing: Easing.inOut(Easing.sin) }),
            ]),
            Animated.parallel([
              Animated.timing(glowBreath.opacity, { toValue: 0.28, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleX, { toValue: 0.86, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleY, { toValue: 0.82, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.opacity, { toValue: 1, duration: 760, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.scale, { toValue: 0.84, duration: 760, easing: Easing.inOut(Easing.sin) }),
            ]),
          ]),
        )
      : Animated.loop(
          Animated.sequence([
            Animated.parallel([
              Animated.timing(glowBreath.opacity, { toValue: 1, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleX, { toValue: 1.08, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleY, { toValue: 1.16, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.opacity, { toValue: 0.78, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.scale, { toValue: 1.26, duration: 1650, easing: Easing.inOut(Easing.sin) }),
            ]),
            Animated.parallel([
              Animated.timing(glowBreath.opacity, { toValue: 0.5, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleX, { toValue: 0.93, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(glowBreath.scaleY, { toValue: 0.9, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.opacity, { toValue: 1, duration: 1650, easing: Easing.inOut(Easing.sin) }),
              Animated.timing(dotBreath.scale, { toValue: 0.94, duration: 1650, easing: Easing.inOut(Easing.sin) }),
            ]),
          ]),
        );
    void loop.start();
    cleanup(() => {
      loop.stop();
    });
  });

  effect(() => {
    const hasAction = Boolean(props.action);
    if (!hadAction && hasAction && !reduceMotion()) {
      void actionMotion.play({
        delay: 65,
        duration: 200,
        easing: Easing.out(Easing.cubic),
        keyframes: { opacity: [0, 1], translateX: [6, 0], scale: [0.94, 1] },
      });
    } else if (hasAction) {
      actionMotion.reset();
    }
    hadAction = hasAction;
  });

  const dot = () => (
    <View
      style={{
        width: 6,
        height: 6,
        borderRadius: 999,
        backgroundColor: palette().dot,
        opacity: dotBreath.opacity,
      }}
      class="shrink-0"
    />
  );

  return (
    <View
      ref={props.pillRef}
      testID={props.onPress ? undefined : props.testID}
      accessibilityLabel={props.onPress ? undefined : props.accessibilityLabel}
      onMouseEnter={() => {
        hovered.set(true);
        props.onMouseEnter?.();
      }}
      onMouseLeave={() => {
        hovered.set(false);
        props.onMouseLeave?.();
      }}
      style={[
        hovered() ? LUMINOUS_PILL_HOVER_STYLE : LUMINOUS_PILL_STYLE,
        { backgroundImage: palette().bg, height: 45 },
        hoverMotion.style,
        props.style,
      ]}
      class={`flex-row items-center gap-3 pl-[18px] ${props.action ? "pr-[7px]" : "pr-[22px]"} ${hovered() ? palette().hoverBorder : palette().border} ${surfaceShellClass("toast")} ${props.class ?? ""}`}
    >
      <View
        style={{
          position: "absolute",
          top: -15,
          left: 22,
          right: 22,
          height: 32,
          borderRadius: 999,
          backgroundColor: palette().topGlow,
          filter: "blur(13px)",
          pointerEvents: "none",
          ...glowBreath.style,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: 5,
          top: 6.5,
          width: 32,
          height: 32,
          borderRadius: 16,
          backgroundColor: palette().dotHalo,
          filter: "blur(9px)",
          pointerEvents: "none",
          ...dotBreath.style,
        }}
      />
      <View
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 22,
          backgroundImage: "linear-gradient(180deg, #ffffff70 0%, #ffffff00 100%)",
          pointerEvents: "none",
          ...hoverSheen.style,
        }}
      />
      <View
        style={{
          position: "absolute",
          top: -26,
          left: -130,
          width: 110,
          height: 96,
          borderRadius: 999,
          backgroundColor: "#ffffffe8",
          filter: "blur(10px)",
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
          <View style={actionMotion.style} class="shrink-0">
            <Button
              testID={act().testID}
              onPress={act().onPress}
              style={LUMINOUS_PILL_ACTION_STYLE}
              hoverStyle={LUMINOUS_PILL_ACTION_HOVER_STYLE}
              activeStyle={LUMINOUS_PILL_ACTION_ACTIVE_STYLE}
              class="shrink-0 items-center justify-center border-[0.5px] border-black/[0.13] px-3 hover:border-black/[0.3] active:border-black/[0.28]"
            >
              <Text class="text-[13px] font-medium text-foreground">{act().label}</Text>
            </Button>
          </View>
        )}
      </If>
    </View>
  );
}
