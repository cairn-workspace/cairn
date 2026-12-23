import type { StyleProp, ViewRef, ViewStyle } from "nsh";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { FloatingSurface } from "./floating-primitives";
import { Spinner } from "./loading";
import { MacButton, StatusDot } from "./primitives";

export type StatusPillTone = "running" | "neutral" | "waiting" | "error";

export function StatusGlassPill(props: {
  testID: string;
  buttonTestID?: string;
  accessibilityLabel?: string;
  tone: StatusPillTone;
  tintColor: string;
  loading?: boolean;
  message: string;
  preset?: "pill" | "toast";
  action?: { testID?: string; label: string; disabled?: boolean; onPress: () => void };
  tintStyle?: ViewStyle;
  bloomStyle?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<ViewStyle>;
  surfaceRef?: (el: ViewRef) => void;
  onLayout?: (e: { bounds: { size: { width: number; height: number } } }) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onPress?: () => void;
  class?: string;
}) {
  const compact = () => (props.preset ?? "pill") === "pill";
  const body = () => (
    <>
      <If when={props.loading}>
        <Spinner size={12} />
      </If>
      <If when={!props.loading}>
        <StatusDot tone={props.tone} size={6} />
      </If>
      <View style={props.textStyle} class="min-w-0 shrink">
        <Text
          class={`min-w-0 shrink text-foreground ${compact() ? "text-[13px] leading-[18px]" : "text-[13.5px] leading-[19px]"}`}
          style={{ numberOfLines: compact() ? 1 : 3 }}
        >
          {props.message}
        </Text>
      </View>
    </>
  );

  return (
    <FloatingSurface
      preset={props.preset ?? "pill"}
      testID={props.buttonTestID ? undefined : props.testID}
      surfaceRef={props.surfaceRef}
      onLayout={props.onLayout}
      style={{ glassTintColor: `${props.tintColor}14` }}
      class={`${compact() ? "h-8 max-w-full gap-2 pl-3 pr-1" : `min-h-[42px] gap-2.5 py-1.5 pl-4 ${props.action ? "pr-2" : "pr-5"}`} flex-row items-center ${props.class ?? ""}`}
    >
      <If when={props.tintStyle}>
        {(tint) => (
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              pointerEvents: "none",
              ...tint(),
            }}
          />
        )}
      </If>
      <If when={props.bloomStyle}>
        {(bloom) => (
          <View
            style={[
              {
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                pointerEvents: "none",
              },
              bloom(),
            ]}
          />
        )}
      </If>
      <If when={props.onPress}>
        <Button
          testID={props.buttonTestID ?? props.testID}
          accessibilityLabel={props.accessibilityLabel ?? props.message}
          onMouseEnter={props.onMouseEnter}
          onMouseLeave={props.onMouseLeave}
          onPress={props.onPress}
          class="min-h-[28px] min-w-0 shrink flex-row items-center gap-2.5"
        >
          {body()}
        </Button>
      </If>
      <If when={!props.onPress}>
        <View class="min-w-0 shrink flex-row items-center gap-2 pr-1">
          {body()}
        </View>
      </If>
      <If when={props.action}>
        {(action) => (
          <MacButton
            testID={action().testID}
            label={action().label}
            disabled={action().disabled}
            class={compact() ? "h-6 rounded-full" : undefined}
            onPress={action().onPress}
          />
        )}
      </If>
    </FloatingSurface>
  );
}
