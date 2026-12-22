import { type JSX, type ScrollProps, Text, View, type ViewStyle } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { Icon } from "./icons";
import { FILL } from "./surface-tokens";
import { AppScroll } from "./app-scroll";

export const TOP_BAR_HEIGHT = 52;
const TOP_BAR_FADE = "linear-gradient(to bottom, transparent 30px, black 54px)";
const UNDER_BAR: ViewStyle = { marginTop: -TOP_BAR_HEIGHT, maskImage: TOP_BAR_FADE };

export function TopBar(props: { class?: string; children?: JSX.Element }) {
  return (
    <TitleBar class={`h-[52px] w-full ${props.class ?? ""}`} style={{ zIndex: 1 }}>
      {props.children}
    </TitleBar>
  );
}

export function TopBarScroll(props: {
  testID?: string;
  ref?: ScrollProps["ref"];
  style?: ViewStyle;
  contentClass?: string;
  contentStyle?: ViewStyle;
  onScroll?: ScrollProps["onScroll"];
  children?: JSX.Element;
}) {
  return (
    <AppScroll
      testID={props.testID}
      ref={props.ref}
      onScroll={props.onScroll}
      class="flex-1"
      style={{ ...UNDER_BAR, ...props.style }}
      scrollbarInset={{ top: TOP_BAR_HEIGHT }}
      contentClass="min-h-full"
    >
      <View class="w-full shrink-0" style={{ height: TOP_BAR_HEIGHT }} />
      <View class={props.contentClass} style={props.contentStyle}>{props.children}</View>
    </AppScroll>
  );
}

export function BackButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-7 flex-row items-center gap-1 rounded-[8px] px-2 active:bg-foreground/[0.14] ${FILL.idle}`}
    >
      <Icon name="back" size={16} tone="fg" />
      <Text class="text-[13px] text-foreground">{props.label}</Text>
    </Button>
  );
}

export function MenuActionRow(props: { testID: string; icon: string; label: string; class?: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-8 flex-row items-center gap-2 rounded-[9px] px-2.5 active:bg-foreground/[0.14] ${FILL.idle} ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={16} tone="muted" />
      <Text class="text-[13px] text-foreground">{props.label}</Text>
    </Button>
  );
}
