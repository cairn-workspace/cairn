export { desktopWindowTitleBar } from "./window-title-bar";
import type { PopupItems } from "../lib/popup-menu";
import { menuOpener } from "./menu-button";
import { context, type JSX, type ScrollProps, signal, Text, token, View, type ViewStyle } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { inFront } from "./app-focus";
import { GlassFill } from "./glass-fill";
import { Icon } from "./icons";
import { barHeight, barTop, footRoom, isPhone } from "../lib/phone";
import { FILL, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";
import { AppScroll, type AppScrollProps } from "./app-scroll";
import { bottomScrim, type Edge, footEdge, MASK, SCRIM, SCRIM_INACTIVE, topMask, topScrim } from "./scroll-edge";

const PHONE_BUTTON_PX = 44;
const PHONE_SCRIM = { middle: 0.78, through: 0.03 };
const PHONE_SCRIM_SPILL_PX = 20;
const PHONE_SCRIM_RAMP_PX = 24;
const rampUp = () => (isPhone ? edge(SCRIM).height / PHONE_SCRIM_RAMP_PX : 1);
const edge = (of: Edge): Edge => (isPhone ? { ...PHONE_SCRIM, height: barHeight() + PHONE_SCRIM_SPILL_PX } : of);

export function TopBar(props: { class?: string; children?: JSX.Element }) {
  if (isPhone) return <PhoneBar>{props.children}</PhoneBar>;
  return (
    <TitleBar class={`h-[52px] w-full ${props.class ?? ""}`} style={{ zIndex: 1 }}>
      {props.children}
    </TitleBar>
  );
}

export const PhoneBack = context<{ label: string; go: () => void; icon?: string; badge?: boolean } | null>(null);

function PhoneBar(props: { children?: JSX.Element }) {
  const back = PhoneBack();
  return (
    <View testID="phone-bar" class="w-full flex-row items-center px-3" style={{ paddingTop: barTop(), height: barHeight(), zIndex: 1 }}>
      <If when={back}>
        {(to) => (
          <View class="relative shrink-0">
            <Button
              testID="phone-back"
              accessibilityLabel={to().label}
              onPress={() => to().go()}
              style={{ ...SURFACE_PRESETS.capsule, width: PHONE_BUTTON_PX, height: PHONE_BUTTON_PX }}
              class={`group shrink-0 items-center justify-center ${surfaceShellClass("capsule")}`}
            >
              <GlassFill corner={999} pressable />
              <Icon name={to().icon ?? "back"} size={18} tone="fg" />
            </Button>
            <If when={Boolean(to().badge)}>
              <View testID="phone-bar-badge" class="absolute right-0.5 top-0.5 h-2.5 w-2.5 rounded-full" style={{ pointerEvents: "none", backgroundColor: "rgb(214, 104, 72)" }} />
            </If>
          </View>
        )}
      </If>
      <View class="min-w-0 flex-1 flex-row items-center">{props.children}</View>
    </View>
  );
}

export function TopBarScroll(props: {
  testID?: string;
  surface: "background" | "panel" | "translucent";
  ref?: ScrollProps["ref"];
  foot?: number;
  solidFoot?: boolean;
  style?: ViewStyle;
  contentClass?: string;
  contentStyle?: ViewStyle;
  onScroll?: ScrollProps["onScroll"];
  onWheel?: ScrollProps["onWheel"];
  onScrollDragStart?: ScrollProps["onScrollDragStart"];
  onScrollDragEnd?: ScrollProps["onScrollDragEnd"];
  onScrollBarDrag?: AppScrollProps["onScrollBarDrag"];
  children?: JSX.Element;
}) {
  const scrolled = signal(0);
  const below = signal(props.solidFoot && props.foot ? footEdge(props.foot).height : 0);
  const surface = () => (props.surface === "translucent" ? null : props.surface);
  return (
    <View class="min-h-0 flex-1" style={{ marginTop: -barHeight() }}>
      <AppScroll
        testID={props.testID}
        ref={props.ref}
        onScroll={(e) => {
          scrolled.set(Math.max(0, Math.min(edge(SCRIM).height, e.offset.y * rampUp())));
          if (props.foot) below.set(Math.max(0, Math.min(footEdge(props.foot).height, e.contentSize.height - e.size.height - e.offset.y)));
          props.onScroll?.(e);
        }}
        onWheel={props.onWheel}
        onScrollDragStart={props.onScrollDragStart}
        onScrollDragEnd={props.onScrollDragEnd}
        onScrollBarDrag={props.onScrollBarDrag}
        class="flex-1"
        style={{ ...(surface() ? {} : { maskImage: topMask(scrolled(), edge(MASK)) }), ...props.style }}
        scrollbarInset={{ top: barHeight() }}
        contentClass="min-h-full"
      >
        <View class="w-full shrink-0" style={{ height: barHeight() }} />
        <View class={props.contentClass} style={props.contentStyle}>{props.children}</View>
        <If when={!props.foot && footRoom() > 0}>
          <View class="w-full shrink-0" style={{ height: footRoom() }} />
        </If>
      </AppScroll>
      <If when={surface()}>
        {(name) => (
          <View
            testID={props.testID ? `${props.testID}-edge` : undefined}
            class="absolute inset-x-0 top-0"
            style={{
              height: edge(SCRIM).height,
              pointerEvents: "none",
              backgroundImage: topScrim(token(name()), scrolled(), inFront() ? edge(SCRIM) : edge(SCRIM_INACTIVE)),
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
              backgroundImage: bottomScrim(token(name()), below(), props.foot ?? 0, props.solidFoot),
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
      class={`h-7 flex-row items-center gap-1 rounded-[8px] px-2 active:bg-foreground/[0.14] ${FILL.idle}`}
    >
      <Icon name="back" size={16} tone="fg" />
      <Text class="text-[13px] text-foreground">{props.label}</Text>
    </Button>
  );
}

export function MenuActionRow(props: { testID: string; icon: string; label: string; class?: string; onPress?: () => void; menu?: () => PopupItems }) {
  const menu = menuOpener();
  return (
    <Button
      testID={props.testID}
      ref={menu.ref}
      onPress={() => (props.menu ? void menu.open(props.menu()) : props.onPress?.())}
      style={{ borderCurve: "continuous" }}
      class={`h-8 flex-row items-center gap-2 rounded-[9px] first:rounded-t-[12px] last:rounded-b-[12px] px-2.5 active:bg-foreground/[0.14] ${FILL.idle} ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={16} tone="muted" />
      <Text class="text-[13px] text-foreground">{props.label}</Text>
    </Button>
  );
}
