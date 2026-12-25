export { desktopWindowTitleBar } from "./window-title-bar";
import { type GestureResponderEvent, type JSX, lifecycle, type ScrollProps, signal, Text, token, View, type ViewStyle } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { Icon } from "./icons";
import { FILL } from "./surface-tokens";
import { AppScroll } from "./app-scroll";
import { bottomScrim, footEdge, SCRIM, SCRIM_INACTIVE, TOP_BAR_HEIGHT, topMask, topScrim, underTabs } from "./scroll-edge";

export function TopBar(props: { class?: string; children?: JSX.Element }) {
  return (
    <TitleBar class={`h-[52px] w-full ${props.class ?? ""}`} style={{ zIndex: 1 }}>
      {props.children}
    </TitleBar>
  );
}

export function TopBarScroll(props: {
  testID?: string;
  surface: "background" | "panel" | "translucent";
  ref?: ScrollProps["ref"];
  foot?: number;
  style?: ViewStyle;
  contentClass?: string;
  contentStyle?: ViewStyle;
  onScroll?: ScrollProps["onScroll"];
  onPressDown?: (e: GestureResponderEvent) => void;
  onContentHeight?: (height: number) => void;
  children?: JSX.Element;
}) {
  const scrolled = signal(0);
  const below = signal(0);
  const topEdge = () => {
    const edge = lifecycle() === "active" ? SCRIM : SCRIM_INACTIVE;
    return props.surface === "panel" ? underTabs(edge) : edge;
  };
  const surface = () => (props.surface === "translucent" ? null : props.surface);
  return (
    <View class="min-h-0 flex-1" style={{ marginTop: -TOP_BAR_HEIGHT }}>
      <AppScroll
        fadeEdges={false}
        testID={props.testID}
        ref={props.ref}
        onScroll={(e) => {
          scrolled.set(Math.max(0, Math.min(SCRIM.height, e.offset.y)));
          if (props.foot) below.set(Math.max(0, Math.min(footEdge(props.foot).height, e.contentSize.height - e.size.height - e.offset.y)));
          props.onScroll?.(e);
        }}
        class="flex-1"
        style={{ ...(surface() ? {} : { maskImage: topMask(scrolled()) }), ...props.style }}
        scrollbarInset={{ top: TOP_BAR_HEIGHT }}
        contentClass="min-h-full"
      >
        <View class="w-full shrink-0" style={{ height: TOP_BAR_HEIGHT }} />
        <View class={props.contentClass} style={props.contentStyle} onLayout={(e) => props.onContentHeight?.(e.bounds.size.height)} onTouchStart={(e) => props.onPressDown?.(e)}>{props.children}</View>
      </AppScroll>
      <If when={surface()}>
        {(name) => (
          <View
            testID={props.testID ? `${props.testID}-edge` : undefined}
            class="absolute inset-x-0 top-0"
            style={{
              height: SCRIM.height,
              pointerEvents: "none",
              backgroundImage: topScrim(token(name()), scrolled(), topEdge()),
            }}
          />
        )}
      </If>
      <If when={props.foot ? surface() : null}>
        {(name) => (
          <View
            testID={props.testID ? `${props.testID}-foot` : undefined}
            class="absolute inset-x-0 bottom-0"
            style={{
              height: footEdge(props.foot ?? 0).height,
              pointerEvents: "none",
              backgroundImage: bottomScrim(token(name()), below(), props.foot ?? 0),
            }}
          />
        )}
      </If>
    </View>
  );
}

export function BackButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-7 flex-row items-center gap-1 rounded-small px-2 ${FILL.press}`}
    >
      <Icon name="back" size={16} tone="fg" />
      <Text class="text-body text-foreground">{props.label}</Text>
    </Button>
  );
}

export function MenuActionRow(props: { testID: string; icon: string; label: string; class?: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-8 flex-row items-center gap-2 rounded-row first:rounded-t-card last:rounded-b-card px-2.5 ${FILL.press} ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={16} tone="muted" />
      <Text class="text-body text-foreground">{props.label}</Text>
    </Button>
  );
}
