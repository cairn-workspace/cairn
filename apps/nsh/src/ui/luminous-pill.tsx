import { type JSX, type StyleProp, Text, View, type ViewStyle } from "nsh";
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
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  class?: string;
  action?: LuminousPillAction;
  children?: JSX.Element;
}) {
  const palette = () => LUMINOUS_PILL_TONES[props.tone];

  const glowLayers = () => (
    <>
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
        }}
      />
    </>
  );

  const dot = () => (
    <View
      style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: palette().dot }}
      class="shrink-0"
    />
  );

  if (props.action) {
    const act = props.action;
    return (
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        style={[
          LUMINOUS_PILL_STYLE,
          { backgroundImage: palette().bg, height: 45 },
          props.style,
        ]}
        class={`flex-row items-center gap-2.5 pl-[18px] pr-[7px] ${palette().border} ${surfaceShellClass("toast")} ${props.class ?? ""}`}
      >
        {glowLayers()}
        <If when={props.onPress}>
          {(press) => (
            <Button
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
        <View class="shrink-0 flex-row items-center gap-2">
          <View class="h-4 w-px bg-foreground/12" />
          <Button
            testID={act.testID}
            onPress={act.onPress}
            style={{ height: 31, borderRadius: 8, borderCurve: "continuous" }}
            class="shrink-0 items-center justify-center bg-foreground/[0.045] px-2.5 hover:bg-foreground/[0.085] active:bg-foreground/[0.13]"
          >
            <Text class="text-[13px] font-medium text-foreground">{act.label}</Text>
          </Button>
        </View>
      </View>
    );
  }

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      style={[
        LUMINOUS_PILL_STYLE,
        { backgroundImage: palette().bg, height: 45 },
        props.style,
      ]}
      class={`flex-row items-center gap-[15px] pl-[18px] pr-[22px] ${palette().border} ${surfaceShellClass("toast")} ${props.class ?? ""}`}
    >
      {glowLayers()}
      {dot()}
      {props.children}
    </Button>
  );
}
