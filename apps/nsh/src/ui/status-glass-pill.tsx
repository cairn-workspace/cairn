import type { StyleProp, ViewRef, ViewStyle } from "nsh";
import { colorScheme, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FloatingSurface } from "./floating-primitives";
import { Spinner } from "./loading";
import { MacButton } from "./primitives";
import { NOTICE_INK, noticeGlow, noticeHalo, type NoticeTone } from "./surface-tokens";

const COVER: ViewStyle = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" };
const DOT_BOX = 16;

function NoticeDot(props: { tone: NoticeTone; loading?: boolean }) {
  return (
    <View class="relative h-4 w-4 shrink-0 items-center justify-center">
      <View style={[{ pointerEvents: "none" }, noticeHalo(props.tone, DOT_BOX)]} />
      <If when={props.loading}>
        <Spinner size={12} />
      </If>
      <If when={!props.loading}>
        <View class="h-[6px] w-[6px] rounded-full" style={{ backgroundColor: colorScheme() === "dark" ? NOTICE_INK[props.tone].darkDot : NOTICE_INK[props.tone].dot }} />
      </If>
    </View>
  );
}

export function StatusGlassPill(props: {
  testID: string;
  buttonTestID?: string;
  accessibilityLabel?: string;
  tone: NoticeTone;
  loading?: boolean;
  message: string;
  preset?: "pill" | "toast";
  action?: { testID?: string; label: string; disabled?: boolean; onPress: () => void };
  glowStyle?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<ViewStyle>;
  surfaceRef?: (el: ViewRef) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  onPress?: () => void;
}) {
  const compact = () => (props.preset ?? "pill") === "pill";
  const body = () => (
    <>
      <NoticeDot tone={props.tone} loading={props.loading} />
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
      class={`flex-row items-center ${compact() ? "h-8 max-w-full gap-2 pl-2 pr-1" : `min-h-[44px] gap-2 py-1.5 pl-3 ${props.action ? "pr-2.5" : "pr-5"}`}`}
    >
      <View class={`overflow-hidden ${compact() ? "rounded-full" : "rounded-[15px]"}`} style={[COVER, { borderCurve: "continuous" }, props.glowStyle]}>
        <Each of={noticeGlow(props.tone)} key="index">{(layer) => <View style={layer()} />}</Each>
      </View>
      <If when={props.onPress}>
        <Button
          testID={props.buttonTestID ?? props.testID}
          accessibilityLabel={props.accessibilityLabel ?? props.message}
          onMouseEnter={props.onMouseEnter}
          onMouseLeave={props.onMouseLeave}
          onPress={props.onPress}
          class="min-h-[28px] min-w-0 shrink flex-row items-center gap-2"
        >
          {body()}
        </Button>
      </If>
      <If when={!props.onPress}>
        <View class="min-w-0 shrink flex-row items-center gap-2 pr-1">{body()}</View>
      </If>
      <If when={props.action}>
        {(action) => (
          <MacButton
            testID={action().testID}
            label={action().label}
            disabled={action().disabled}
            class={compact() ? "h-6 rounded-full" : "h-6"}
            onPress={action().onPress}
          />
        )}
      </If>
    </FloatingSurface>
  );
}
