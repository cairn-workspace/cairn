import type { AnimatedValue, ContextMenuEvent, JSX, LayoutAnimationAnimation, ViewStyle } from "nsh";
import { Canvas, type CanvasRenderingContext2D, effect, Image, platform, reduceMotion, signal, Text, token, View } from "nsh";
import type { ViewRef } from "nsh";
import { currentWindow, Menu, type MenuItem, type WindowRef } from "nsh/desktop";
import { Button } from "nsh/base";
import type { CairnContextUsage } from "../api/types";
import { formatCompactTokens } from "../lib/format";
import {
  computeAnchoredOrigin,
  FloatingSurface,
  FloatingWindow,
  NativePressButton,
  shouldMovePopup,
} from "./floating-primitives";
import { FIELD_SHELL } from "./fields";
import { dimmedBehind } from "./app-focus";
import { EngineMark, hasEngineMark, Icon, Mark } from "./icons";
import { Spinner } from "./loading";
import { SegmentButton } from "./option-row";
import { type BadgeGlyph, badgeUri } from "./badge-glyphs";
import { FILL, HOVER_FADE, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

export { NativePressButton };

export type Tone = "neutral" | "accent" | "running" | "waiting" | "done" | "error";

const isMac = platform.os === "macos";

export const glassCapsuleStyle: ViewStyle = SURFACE_PRESETS.capsule;

export const glassCardStyle: ViewStyle = SURFACE_PRESETS.popover;

export const glassPanelStyle: ViewStyle = SURFACE_PRESETS.popover;

export const CONTROL_FILL = `${HOVER_FADE} bg-foreground/[0.08] hover:bg-foreground/[0.12] active:bg-foreground/[0.18]`;
const CONTROL_SHAPE = "h-[26px] flex-row items-center justify-center rounded-[7px]";

type MenuItems = readonly (MenuItem | null | undefined | false)[];

function pressOrMenu(props: { onPress?: () => void; menu?: () => MenuItems }, view: ViewRef | undefined) {
  if (props.menu) void popupMenuAt(view, props.menu(), { zoom: 1 });
  else props.onPress?.();
}

export function MacButton(props: {
  label: string;
  variant?: "default" | "primary";
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  onPress?: () => void;
  menu?: () => MenuItems;
}) {
  let view: ViewRef | undefined;
  const off = () => props.disabled || props.busy;
  const primary = () => props.variant === "primary" && !props.disabled;
  const skin = () => {
    if (primary()) return props.busy ? "bg-primary" : `${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`;
    return off() ? "bg-foreground/[0.05]" : CONTROL_FILL;
  };
  const tone = () => {
    if (primary()) return "text-primary-foreground";
    return props.disabled ? "text-muted-foreground" : "text-foreground";
  };
  return (
    <Button
      testID={props.testID}
      disabled={off()}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      ref={(r: ViewRef) => {
        view = r;
      }}
      onPress={() => pressOrMenu(props, view)}
      style={{ borderCurve: "continuous" }}
      class={`relative ${CONTROL_SHAPE} px-3 ${skin()} ${props.class ?? ""}`}
    >
      <Text class={`text-[13px] ${tone()}`} style={{ numberOfLines: 1, opacity: props.busy ? 0 : 1 }}>
        {props.label}
      </Text>
      <If when={props.busy}>
        <View class="absolute inset-0 items-center justify-center">
          <Spinner size={13} tone={primary() ? "primary-foreground" : "muted-foreground"} />
        </View>
      </If>
    </Button>
  );
}

export function PopUpButton(props: {
  testID?: string;
  accessibilityLabel: string;
  value: string;
  icon?: JSX.Element;
  disabled?: boolean;
  look?: "button" | "field" | "plain";
  items: () => readonly (MenuItem | null | undefined | false)[];
}) {
  const look = () => props.look ?? "button";
  const shell = () => {
    if (look() === "field") return `flex-row items-center pl-3 pr-2 ${FIELD_SHELL} ${props.disabled ? "" : FILL.idle}`;
    if (look() === "plain") return `h-[30px] flex-row items-center rounded-[9px] pl-2.5 pr-2 active:bg-foreground/[0.14] ${props.disabled ? "" : FILL.idle}`;
    return `${CONTROL_SHAPE} pl-2.5 pr-1.5 ${props.disabled ? "bg-foreground/[0.05]" : CONTROL_FILL}`;
  };
  return (
    <NativeMenuButton
      testID={props.testID}
      accessibilityLabel={`${props.accessibilityLabel}，${props.value}`}
      disabled={props.disabled}
      zoom={1}
      items={props.items}
      style={{ borderCurve: "continuous", maxWidth: 260 }}
      class={`shrink-0 gap-2 ${shell()}`}
    >
      <If when={props.icon}>{props.icon}</If>
      <Text
        class={`min-w-0 shrink text-[13px] ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.value}
      </Text>
      <Icon name={look() === "button" ? "chevrons-up-down" : "chevron-down"} size={16} tone="muted" />
    </NativeMenuButton>
  );
}

export function StatusDot(props: { tone: Tone; size?: number; testID?: string }) {
  const bg = () => {
    switch (props.tone) {
      case "running":
        return "bg-status-running";
      case "waiting":
        return "bg-status-waiting";
      case "error":
        return "bg-status-error";
      case "accent":
        return "bg-accent";
      case "done":
      case "neutral":
        return "bg-muted-foreground/50";
    }
  };
  const s = () => props.size ?? 7;
  return <View testID={props.testID} class={`rounded-full shrink-0 ${bg()}`} style={{ width: s(), height: s() }} />;
}

export function LocalBadge() {
  return (
    <Text class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1 py-[1px] text-[10px] text-muted-foreground">本机</Text>
  );
}

export function StatusBadge(props: { label: string; tone?: Tone }) {
  const cls = () => {
    switch (props.tone ?? "neutral") {
      case "running":
        return "bg-status-running-soft text-status-running";
      case "waiting":
        return "bg-status-waiting-soft text-status-waiting";
      case "error":
        return "bg-status-error-soft text-status-error";
      case "accent":
        return "bg-accent-soft text-accent";
      case "done":
        return "bg-status-done-soft text-status-done";
      case "neutral":
        return "bg-muted text-muted-foreground";
    }
  };
  return (
    <View class={`rounded-md px-1.5 py-0.5 shrink-0 ${cls()}`}>
      <Text class="text-[12px] font-medium" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

export const TOOLBAR_ICON_SIZE = 18;
const TOOLBAR_PLUS_SIZE = 20;
export const TOOLBAR_BUTTON = "h-7 w-7";
const toolbarGlyph = (icon: string) => ({ size: icon === "plus" ? TOOLBAR_PLUS_SIZE : TOOLBAR_ICON_SIZE }) as const;

export function GlassCircleButton(props: {
  icon: string;
  accessibilityLabel: string;
  size?: number;
  active?: boolean;
  testID?: string;
  onPress?: () => void;
  menu?: () => MenuItems;
}) {
  let view: ViewRef | undefined;
  const dim = () => props.size ?? 36;
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      ref={(r: ViewRef) => {
        view = r;
      }}
      onPress={() => pressOrMenu(props, view)}
      style={{ ...glassCapsuleStyle, width: dim(), height: dim() }}
      class={`group items-center justify-center shrink-0 ${surfaceShellClass("capsule")}`}
    >
      <View
        class={`items-center justify-center rounded-full group-active:bg-foreground/[0.14] ${
          props.active ? FILL.selected : "group-hover:bg-foreground/[0.055]"
        }`}
        style={{ width: dim() - 8, height: dim() - 8 }}
      >
        <View class={dimmedBehind()}>
          <Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" />
        </View>
      </View>
    </Button>
  );
}

export function GlassIconButton(props: {
  icon: string;
  accessibilityLabel: string;
  active?: boolean;
  loading?: boolean;
  testID?: string;
  onPress?: () => void;
  menu?: () => MenuItems;
}) {
  let view: ViewRef | undefined;
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.loading}
      ref={(r: ViewRef) => {
        view = r;
      }}
      onPress={() => pressOrMenu(props, view)}
      class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center active:bg-foreground/[0.14] shrink-0 ${props.active ? FILL.selected : FILL.idle}`}
    >
      <If when={props.loading}>
        <Spinner size={14} />
      </If>
      <If when={!props.loading}>
        <View class={dimmedBehind()}>
          <Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" />
        </View>
      </If>
    </Button>
  );
}

export function PanelToggleGlyph(props: { side: "left" | "right"; shown: AnimatedValue }) {
  const bar = () => (props.side === "left" ? { left: 6.5 } : { right: 6.5 });
  return (
    <View class={dimmedBehind()} style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
      <View class="border-[1.5px] border-foreground" style={{ width: 16, height: 16, borderRadius: 4, borderCurve: "continuous" }} />
      <View
        class="bg-foreground"
        style={{
          position: "absolute",
          top: 3,
          width: 1.5,
          height: 14,
          borderRadius: 0.75,
          ...bar(),
          transform: [
            { translateX: props.shown.interpolate({ inputRange: [0, 1], outputRange: [props.side === "left" ? -1 : 1, 0] }) },
            { scaleY: props.shown.interpolate({ inputRange: [0, 1], outputRange: [0.43, 1] }) },
          ],
        }}
      />
    </View>
  );
}

export function PanelToggleButton(props: {
  side: "left" | "right";
  shown: AnimatedValue;
  accessibilityLabel: string;
  testID: string;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center active:bg-foreground/[0.14] shrink-0 ${FILL.idle}`}
    >
      <PanelToggleGlyph side={props.side} shown={props.shown} />
    </Button>
  );
}

export function GlassPillGroup(props: { children?: JSX.Element; class?: string }) {
  return (
    <View
      style={glassCapsuleStyle}
      class={`h-9 flex-row items-center px-1 ${surfaceShellClass("capsule")} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export function SettingsIconBadge(props: { icon: BadgeGlyph; size?: number }) {
  const side = () => props.size ?? 24;
  return <Mark src={badgeUri(props.icon)} style={{ width: side(), height: side(), flexShrink: 0 }} />;
}

export function NavHistoryPill(props: {
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
}) {
  return (
    <View
      testID="settings-history-pill"
      style={SURFACE_PRESETS.capsule}
      class={`h-9 flex-row items-center px-1 ${surfaceShellClass("capsule")}`}
    >
      <Button
        testID="settings-history-back"
        accessibilityLabel="后退"
        disabled={!props.canBack}
        onPressDown={props.onBack}
        class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center ${
          props.canBack ? "hover:bg-foreground/[0.055] active:bg-foreground/[0.14]" : "opacity-35"
        }`}
      >
        <Icon name="back" size={20} tone="fg" />
      </Button>
      <View class="h-3.5 w-[0.5px] bg-foreground/[0.12]" />
      <Button
        testID="settings-history-forward"
        accessibilityLabel="前进"
        disabled={!props.canForward}
        onPressDown={props.onForward}
        class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center ${
          props.canForward ? "hover:bg-foreground/[0.055] active:bg-foreground/[0.14]" : "opacity-35"
        }`}
      >
        <Icon name="forward" size={20} tone="fg" />
      </Button>
    </View>
  );
}

export function PopoverDetailRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <View class="flex-row items-start justify-between gap-3 py-1.5 border-b-[0.5px] border-hairline/70 last:border-b-0">
      <Text class="text-[12px] text-muted-foreground shrink-0">{props.label}</Text>
      <Text
        class={`text-[12px] text-foreground flex-1 text-right ${props.mono ? "font-mono" : ""}`}
        style={{ userSelect: "text" }}
      >
        {props.value}
      </Text>
    </View>
  );
}

export function SettingsGroup(props: { title?: string; note?: string; children?: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <If when={props.title}>
        <View class="flex-row items-center justify-between gap-2 px-3.5">
          <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
          <If when={props.note}>
            <Text class="text-[13px] text-muted-foreground">{props.note}</Text>
          </If>
        </View>
      </If>
      <View
        class="rounded-[16px] bg-card px-3.5 overflow-hidden"
        style={{ borderCurve: "continuous" }}
      >
        {props.children}
      </View>
    </View>
  );
}

export function SettingsPressRow(props: {
  testID: string;
  last: boolean;
  onPress: () => void;
  children?: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      onPress={props.onPress}
      class="relative -mx-3.5 min-h-[46px] flex-row items-center gap-3 px-3.5 py-2.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
    >
      {props.children}
      <If when={!props.last}>
        <View class="absolute bottom-0 left-3.5 right-3.5 h-[0.5px] bg-hairline" />
      </If>
    </Button>
  );
}

export function SettingsRow(props: {
  label: string;
  description?: string;
  problem?: string | null;
  iconBadge?: JSX.Element;
  disclosure?: boolean;
  bordered?: boolean;
  children?: JSX.Element;
}) {
  return (
    <View
      class={`min-h-[46px] flex-row items-center gap-3 py-2 ${props.bordered === false ? "" : "border-b-[0.5px] border-hairline last:border-b-0"}`}
    >
      <If when={props.iconBadge}>{props.iconBadge}</If>
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="text-[13px] font-normal text-foreground">{props.label}</Text>
        <If when={props.problem}>
          <Text class="text-[12px] text-status-error">{props.problem}</Text>
        </If>
        <If when={!props.problem && props.description}>
          <Text class="text-[12px] text-muted-foreground">{props.description}</Text>
        </If>
      </View>
      <View class="shrink-0 max-w-[60%] flex-row items-center gap-1.5 justify-end">
        {props.children}
        <If when={props.disclosure}>
          <Icon name="chevron-right" size={16} tone="muted" />
        </If>
      </View>
    </View>
  );
}

const SEGMENT_SLIDE: LayoutAnimationAnimation = { type: "bezier", duration: 300, bezier: [0.16, 1, 0.3, 1] };

export function SegmentedControl(props: {
  value: string;
  options: readonly { id: string; label: string; icon?: string; badge?: string }[];
  testIDPrefix?: string;
  fullWidth?: boolean;
  onChange: (id: string) => void;
}) {
  const spans = signal<Record<string, { left: number; width: number }>>({});
  const chosen = () => spans()[props.value];
  let fill: ViewRef | undefined;
  const choose = (id: string) => {
    if (id === props.value) return;
    if (!reduceMotion()) fill?.animateLayout(SEGMENT_SLIDE);
    props.onChange(id);
  };
  const track = () => (
    <View class={`relative h-8 flex-row items-center gap-0.5 ${props.fullWidth ? "w-full" : ""}`}>
      <If when={chosen()}>
        {(span) => (
          <View
            ref={(ref) => {
              fill = ref ?? undefined;
            }}
            testID={props.testIDPrefix ? `${props.testIDPrefix}-fill` : undefined}
            style={{ position: "absolute", top: 0, left: span().left, width: span().width, borderCurve: "continuous" }}
            class={`h-8 rounded-[10px] ${FILL.selected}`}
          />
        )}
      </If>
      <Each of={props.options} key={(o) => o.id}>
        {(opt) => (
          <SegmentButton
            testID={props.testIDPrefix ? `${props.testIDPrefix}-${opt().id}` : undefined}
            label={opt().label}
            icon={opt().icon}
            badge={opt().badge}
            selected={props.value === opt().id}
            sharedFill
            fullWidth={props.fullWidth}
            onLayout={(bounds) => spans.update((all) => ({ ...all, [opt().id]: { left: bounds.origin.x, width: bounds.size.width } }))}
            onPressDown={() => choose(opt().id)}
          />
        )}
      </Each>
    </View>
  );
  if (props.fullWidth) {
    return (
      <View
        class="w-full rounded-[12px] bg-foreground/[0.045] p-[3px]"
        style={{ borderCurve: "continuous" }}
      >
        {track()}
      </View>
    );
  }
  return track();
}

export function SectionCard(props: { title?: string; children?: JSX.Element; class?: string }) {
  return (
    <View class={`rounded-xl border border-hairline bg-card/85 overflow-hidden ${props.class ?? ""}`}>
      <If when={props.title}>
        <View class="border-b border-hairline px-3.5 py-2">
          <Text class="text-[13px] font-semibold text-muted-foreground">{props.title}</Text>
        </View>
      </If>
      <View class="p-3.5 gap-2">{props.children}</View>
    </View>
  );
}

function treeConnectorUri(isLast: boolean, height: number): string {
  const stroke = token("tree-line");
  const mid = height / 2;
  const d = isLast ? `M 8 0 V ${mid - 6} Q 8 ${mid} 14 ${mid} H 16` : `M 8 0 V ${height} M 8 ${mid} H 16`;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 ${height}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`,
  )}`;
}

export function BranchLineRow(props: {
  isLast: boolean;
  title: string;
  subtitle?: string;
  tone: Tone;
  runtime?: string | null;
  active?: boolean;
  onPress: () => void;
  onContextMenu?: (e: ContextMenuEvent) => void;
  testID?: string;
}) {
  const height = () => (props.subtitle ? 52 : 32);
  const showDotOverlay = () =>
    props.tone === "running" || props.tone === "waiting" || props.tone === "error";
  return (
    <View class="flex-row items-center pl-1">
    <Image src={treeConnectorUri(props.isLast, height())} style={{ width: 20, height: height() }} />
    <Button
      testID={props.testID}
      onPressDown={props.onPress}
      onPress={props.onPress}
      onContextMenu={props.onContextMenu}
      style={{ height: height() - 2, borderCurve: "continuous" }}
      class={`flex-1 min-w-0 flex-row items-center gap-2 rounded-[10px] pl-1.5 pr-2 ${
        props.active ? FILL.selected : FILL.idle
      }`}
    >
      <If when={hasEngineMark(props.runtime)}>
        <View class="relative items-center justify-center shrink-0" style={{ width: 16, height: 16 }}>
          <EngineMark runtime={props.runtime} size={15} />
          <If when={showDotOverlay()}>
            <View
              style={{ position: "absolute", right: -1, bottom: -1, width: 6, height: 6 }}
              class={`rounded-full ${
                props.tone === "running"
                  ? "bg-status-running"
                  : props.tone === "waiting"
                    ? "bg-status-waiting"
                    : "bg-status-error"
              }`}
            />
          </If>
        </View>
      </If>
      <If when={!hasEngineMark(props.runtime)}>
        <StatusDot tone={props.tone} size={6} />
      </If>
      <View class="flex-1 min-w-0 gap-0.5">
        <Text
          class={`${props.subtitle ? "text-[13px] font-medium" : "text-[13px]"} ${props.active ? "text-sidebar-accent-foreground" : "text-foreground/85"}`}
          style={{ numberOfLines: 1 }}
        >
          {props.title}
        </Text>
        <If when={props.subtitle}>
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.subtitle}
          </Text>
        </If>
      </View>
    </Button>
    </View>
  );
}

export function ContextRing(props: { context?: CairnContextUsage | null; zoom: number }) {

  const tokens = () => props.context?.tokens ?? props.context?.used ?? 0;
  const maxWin = () => props.context?.contextWindow ?? props.context?.limit ?? 0;
  const compactAt = () => props.context?.compactAt ?? 0;

  const pct = () => {
    if (typeof props.context?.ratio === "number" && props.context.ratio >= 0) {
      return Math.min(
        100,
        Math.round(props.context.ratio > 1 ? props.context.ratio : props.context.ratio * 100),
      );
    }
    if (maxWin() > 0 && tokens() >= 0) {
      return Math.min(100, Math.round((tokens() / maxWin()) * 100));
    }
    return 0;
  };

  const nearCompaction = () => pct() >= 75 || (compactAt() > 0 && tokens() >= compactAt() * 0.9);

  const drawRing = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const track = token("muted-foreground");
    const arc = nearCompaction() ? token("status-waiting") : token("foreground");
    const value = pct();
    cx.save();
    cx.scale(size.width / 18, size.height / 18);
    cx.beginPath();
    cx.arc(9, 9, 7, 0, Math.PI * 2);
    cx.strokeStyle = track;
    cx.globalAlpha = 0.3;
    cx.lineWidth = 2;
    cx.stroke();
    cx.globalAlpha = 1;
    if (value > 0) {
      const start = -Math.PI / 2;
      cx.beginPath();
      cx.arc(9, 9, 7, start, value >= 100 ? start + Math.PI * 2 : start + Math.PI * 2 * (value / 100));
      cx.strokeStyle = arc;
      cx.lineWidth = 2;
      cx.lineCap = "round";
      cx.stroke();
    }
    cx.restore();
  };

  const open = signal(false);
  const known = () => maxWin() > 0;
  const compactPct = () => (known() && compactAt() > 0 && compactAt() < maxWin() ? (compactAt() / maxWin()) * 100 : null);

  return (
    <NativePopover
      testID="context-usage"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      zoom={props.zoom}
      width={264}
      estimatedHeight={compactPct() === null ? 62 : 88}
      placement="top"
      align="end"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativePressButton
          testID="context-ring-trigger"
          accessibilityLabel={`上下文已用 ${pct()}%（${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}）`}
          active={open()}
          onHover={warmAnchor}
          onPressDown={toggle}
          class="h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full"
        >
          {measure}
          <Canvas style={{ width: 18, height: 18 }} draw={drawRing} />
        </NativePressButton>
      )}
    >
      <View class="gap-2.5 px-4 py-3.5">
        <View class="flex-row items-baseline gap-2">
          <Text class="flex-1 text-[13px] font-medium text-foreground">{known() ? `上下文已用 ${pct()}%` : "上下文"}</Text>
          <Text class="text-[12px] text-muted-foreground">
            {known() ? `${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}` : "发出消息后显示"}
          </Text>
        </View>
        <View class="relative h-1.5 rounded-full bg-foreground/[0.1]">
          <View
            class={`h-1.5 rounded-full ${nearCompaction() ? "bg-status-waiting" : "bg-foreground"}`}
            style={{ width: `${pct()}%`, minWidth: pct() > 0 ? 6 : 0 }}
          />
          <If when={compactPct() !== null}>
            <View class="w-[2px] rounded-full bg-muted-foreground" style={{ position: "absolute", top: -3, bottom: -3, left: `${compactPct() ?? 0}%` }} />
          </If>
        </View>
        <If when={compactPct() !== null}>
          <Text class="text-[12px] text-muted-foreground">
            {tokens() < compactAt() ? `再用 ${formatCompactTokens(compactAt() - tokens())} 会自动压缩，对话不中断` : "下一轮会自动压缩，对话不中断"}
          </Text>
        </If>
      </View>
    </NativePopover>
  );
}

const MENU_ROW_HEIGHT = 24;
const MENU_SEPARATOR_HEIGHT = 11;
const MENU_VERTICAL_PADDING = 10;

function estimatedMenuHeight(items: readonly (MenuItem | null | undefined | false)[]): number {
  let height = MENU_VERTICAL_PADDING;
  for (const item of items) {
    if (!item) continue;
    height += "type" in item && item.type === "separator" ? MENU_SEPARATOR_HEIGHT : MENU_ROW_HEIGHT;
  }
  return height;
}

export async function popupMenuAt(
  view: ViewRef | undefined,
  items: readonly (MenuItem | null | undefined | false)[],
  options: { zoom: number; above?: boolean },
) {
  const box = await view?.measure();
  if (!box) {
    void Menu.popup(items);
    return;
  }
  const z = options.zoom;
  const y = options.above
    ? Math.max(0, box.pagePosition.y * z - estimatedMenuHeight(items) - 6)
    : (box.pagePosition.y + box.bounds.size.height) * z + 4;
  void Menu.popup(items, { x: box.pagePosition.x * z, y });
}

export function NativeMenuButton(props: {
  testID?: string;
  accessibilityLabel: string;
  class?: string;
  items: () => readonly (MenuItem | null | undefined | false)[];
  zoom: number;
  above?: boolean;
  disabled?: boolean;
  style?: ViewStyle;
  ref?: (ref: ViewRef) => void;
  children?: JSX.Element;
}) {
  let view: ViewRef | undefined;
  return (
    <View
      testID={props.testID}
      ref={(r) => {
        view = r;
        props.ref?.(r);
      }}
      role="button"
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      style={props.style}
      onPress={() => {
        if (!props.disabled) void popupMenuAt(view, props.items(), { zoom: props.zoom, above: props.above });
      }}
      class={props.class}
    >
      {props.children}
    </View>
  );
}

let popoverSerial = 0;
const REOPEN_GUARD_MS = 100;
const POPOVER_VIEWPORT_MARGIN = 8;
const lastPopoverHeights = new Map<string, number>();
const lastPopoverOrigins = new Map<string, { x: number; y: number }>();

export type PopoverTrigger = {
  measure: JSX.Element;
  toggle: () => void;
  warmAnchor: () => void;
  open: boolean;
};

export function NativePopover(props: {
  testID?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  zoom: number;
  width: number;
  estimatedHeight?: number;
  fixedHeight?: number;
  placement: "top" | "bottom";
  align: "start" | "center" | "end";
  offset: number;
  placeAgainst?: () => ViewRef | undefined;
  holdOpen?: boolean;
  trigger: (t: PopoverTrigger) => JSX.Element;
  children: JSX.Element;
}) {
  const host = currentWindow();
  const id = `popover-${++popoverSerial}`;
  const heightKey = props.testID ?? id;
  let triggerBox: ViewRef | undefined;
  let popup: WindowRef | undefined;
  let lastAppliedOrigin: { x: number; y: number } | undefined;
  let closedAt = 0;
  let lastToggledAt = 0;
  const contentHeight = signal(
    props.fixedHeight ?? lastPopoverHeights.get(heightKey) ?? props.estimatedHeight ?? 0,
  );
  const cachedOrigin = signal<{ x: number; y: number } | undefined>(lastPopoverOrigins.get(heightKey));
  const placed = signal(false);

  const computeOrigin = (
    m: { pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } },
    content: { origin: { x: number; y: number }; size: { width: number; height: number } },
    height: number,
  ) =>
    computeAnchoredOrigin({
      contentBounds: content,
      displayBounds: host.state()?.display?.visibleBounds ?? null,
      trigger: {
        x: m.pagePosition.x,
        y: m.pagePosition.y,
        width: m.bounds.size.width,
        height: m.bounds.size.height,
      },
      size: { width: props.width, height },
      zoom: props.zoom,
      placement: props.placement,
      align: props.align,
      offset: props.offset,
      margin: POPOVER_VIEWPORT_MARGIN,
    });

  const warmAnchor = () => {
    void (async () => {
      const target = props.placeAgainst?.() ?? triggerBox;
      const content = host.state()?.contentBounds;
      const height =
        props.fixedHeight || contentHeight() || lastPopoverHeights.get(heightKey) || props.estimatedHeight || 0;
      if (!target || !content || height <= 0) return;
      const m = await target.measure();
      if (!m) return;
      const next = computeOrigin(m, content, height);
      lastPopoverOrigins.set(heightKey, next);
      cachedOrigin.set(next);
    })();
  };

  const close = () => {
    if (!props.open) return;
    closedAt = Date.now();
    props.onOpenChange(false);
  };
  const toggle = () => {
    const now = Date.now();
    if (now - lastToggledAt < 60) return;
    lastToggledAt = now;
    if (props.open) close();
    else if (now - closedAt > REOPEN_GUARD_MS) {
      warmAnchor();
      props.onOpenChange(true);
    }
  };

  const place = async (overrideHeight?: number) => {
    const target = props.placeAgainst?.() ?? triggerBox;
    const content = host.state()?.contentBounds;
    const height =
      props.fixedHeight ||
      overrideHeight ||
      contentHeight() ||
      lastPopoverHeights.get(heightKey) ||
      props.estimatedHeight ||
      0;
    if (!content) {
      placed.set(true);
      return;
    }
    const m = await target?.measure();
    if (!m || !popup || height === 0) return;
    const next = computeOrigin(m, content, height);
    lastPopoverOrigins.set(heightKey, next);
    cachedOrigin.set(next);
    if (shouldMovePopup(lastAppliedOrigin, next)) {
      lastAppliedOrigin = next;
      popup.setBounds({ origin: next });
    }
    placed.set(true);
  };

  effect(() => {
    if (!props.open) {
      placed.set(false);
      lastAppliedOrigin = undefined;
    } else {
      const knownH = props.fixedHeight ?? lastPopoverHeights.get(heightKey) ?? props.estimatedHeight ?? 0;
      if (knownH > 0 && contentHeight() === 0) contentHeight.set(knownH);
      const knownOrigin = cachedOrigin() ?? lastPopoverOrigins.get(heightKey);
      if (knownOrigin && knownH > 0) placed.set(true);
      void place();
    }
  });

  const measure = (
    <View
      ref={(r) => {
        triggerBox = r;
        warmAnchor();
      }}
      onLayout={() => warmAnchor()}
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }}
    />
  );

  return (
    <>
      {props.trigger({ measure, toggle, warmAnchor, open: props.open })}
      <FloatingWindow
        id={id}
        parent={host}
        open={props.open}
        width={props.width}
        height={props.fixedHeight ?? (contentHeight() || props.estimatedHeight)}
        defaultPosition={cachedOrigin() ?? lastPopoverOrigins.get(heightKey)}
        zoom={props.zoom}
        visible={placed()}
        onWindowRef={(w) => {
          popup = w;
          lastAppliedOrigin = cachedOrigin() ?? lastPopoverOrigins.get(heightKey);
          void place();
        }}
        onFocusChange={(e) => {
          if (!e.focused && !props.holdOpen) close();
        }}
        onOpenChange={(e) => {
          if (!e.open) close();
        }}
        onEscape={close}
      >
        <FloatingSurface
            preset="popover"
            testID={props.testID}
            width={props.width}
            fixedHeight={props.fixedHeight}
            zoom={props.zoom}
            onLayout={(e) => {
              if (props.fixedHeight) return;
              const nextH = e.bounds.size.height;
              if (nextH > 0 && Math.abs(nextH - contentHeight()) > 1) {
                lastPopoverHeights.set(heightKey, nextH);
                contentHeight.set(nextH);
                void place(nextH);
              }
            }}
          >
            {props.children}
          </FloatingSurface>
      </FloatingWindow>
    </>
  );
}
