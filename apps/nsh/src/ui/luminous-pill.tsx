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
  const prevTone = signal<LuminousPillTone | null>(null);
  const sweepMotion = createMotion({ initial: { opacity: 0, translateX: 0, rotate: 16 } });
  const glowBreath = createMotion({ initial: { opacity: 0.42 } });
  const dotBreath = createMotion({ initial: { opacity: 1, scale: 0.92 } });
  const toneMotion = createMotion({ initial: { opacity: 1 } });
  const actionMotion = createMotion({ initial: { opacity: 1, translateX: 0, scale: 1 } });
  let lastTone: LuminousPillTone = props.tone;
  let toneSeq = 0;
  let hadAction = Boolean(props.action);

  effect(() => {
    const next = props.tone;
    if (next === lastTone) return;
    const from = lastTone;
    lastTone = next;
    const id = ++toneSeq;
    if (reduceMotion()) {
      prevTone.set(null);
      toneMotion.reset();
      return;
    }
    prevTone.set(from);
    void toneMotion
      .play({
        duration: 420,
        easing: Easing.inOut(Easing.cubic),
        keyframes: { opacity: [0, 1] },
      })
      .then((res) => {
        if (id === toneSeq && res.finished) prevTone.set(null);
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
      glowBreath.opacity.set(0.75);
      dotBreath.opacity.set(1);
      dotBreath.scale.set(1);
      return;
    }
    const lowGlow = active ? 0.38 : 0.6;
    const lowDotOpacity = active ? 0.52 : 0.84;
    const lowScale = active ? 0.9 : 0.95;
    const highScale = active ? 1.38 : 1.12;
    const halfMs = active ? 880 : 1850;
    glowBreath.opacity.set(lowGlow);
    dotBreath.opacity.set(1);
    dotBreath.scale.set(lowScale);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.parallel([
          Animated.timing(glowBreath.opacity, { toValue: 1, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(dotBreath.opacity, { toValue: lowDotOpacity, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(dotBreath.scale, { toValue: highScale, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
        ]),
        Animated.parallel([
          Animated.timing(glowBreath.opacity, { toValue: lowGlow, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(dotBreath.opacity, { toValue: 1, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
          Animated.timing(dotBreath.scale, { toValue: lowScale, duration: halfMs, easing: Easing.inOut(Easing.sin) }),
        ]),
      ]),
      { resetBeforeIteration: false },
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
        { minHeight: 45 },
        props.style,
      ]}
      class={`flex-row items-center gap-3 py-2 pl-[18px] ${props.action ? "pr-[7px]" : "pr-[22px]"} ${hovered() ? palette().hoverBorder : palette().border} ${surfaceShellClass("toast")} ${props.class ?? ""}`}
    >
      <If when={prevTone()}>
        {(t) => (
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              pointerEvents: "none",
              backgroundImage: LUMINOUS_PILL_TONES[t()].bg,
            }}
          >
            <View
              style={{
                position: "absolute",
                top: -15,
                left: 22,
                right: 22,
                height: 32,
                borderRadius: 999,
                backgroundColor: LUMINOUS_PILL_TONES[t()].topGlow,
                filter: "blur(13px)",
                opacity: 0.72,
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
                backgroundColor: LUMINOUS_PILL_TONES[t()].dotHalo,
                filter: "blur(9px)",
                opacity: 0.8,
              }}
            />
          </View>
        )}
      </If>
      <View
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          pointerEvents: "none",
          backgroundImage: palette().bg,
          ...toneMotion.style,
        }}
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
            opacity: glowBreath.opacity,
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
            ...dotBreath.style,
          }}
        />
      </View>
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
              class="shrink-0 items-center justify-center border-[0.5px] border-black/[0.12] px-3 hover:border-black/[0.18] active:border-black/[0.21]"
            >
              <Text class="text-[13px] font-medium text-foreground">{act().label}</Text>
            </Button>
          </View>
        )}
      </If>
    </View>
  );
}
