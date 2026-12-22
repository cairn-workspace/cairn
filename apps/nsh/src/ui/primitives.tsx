import type { ContextMenuEvent, JSX, ViewStyle } from "nsh";
import { colorScheme, effect, Image, platform, signal, Text, token, View } from "nsh";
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
import { EngineMark, hasEngineMark, Icon } from "./icons";
import { Spinner } from "./loading";
import { SegmentButton } from "./option-row";
import { FILL, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

export { NativePressButton };

export type Tone = "neutral" | "accent" | "running" | "waiting" | "done" | "error";

const isMac = platform.os === "macos";

export const glassCapsuleStyle: ViewStyle = SURFACE_PRESETS.capsule;

export const glassCardStyle: ViewStyle = SURFACE_PRESETS.popover;

export const glassPanelStyle: ViewStyle = SURFACE_PRESETS.popover;

export function KeyCap(props: { label: string }) {
  return (
    <View class="h-[18px] min-w-[18px] rounded-[5px] border border-hairline bg-glass-pill px-1 items-center justify-center shrink-0">
      <Text class="text-[11px] font-medium text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export const CONTROL_FILL = "bg-foreground/[0.08] hover:bg-foreground/[0.12] active:bg-foreground/[0.18]";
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
    if (primary()) return props.busy ? "bg-primary" : "bg-primary hover:bg-primary/90 active:bg-primary/75";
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
  width?: number;
  look?: "button" | "field" | "plain";
  items: () => readonly (MenuItem | null | undefined | false)[];
}) {
  const look = () => props.look ?? "button";
  const shell = () => {
    if (look() === "field") return "h-[34px] flex-row items-center rounded-[11px] border border-foreground/[0.16] bg-field pl-3 pr-2.5";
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
      style={{ borderCurve: "continuous", maxWidth: 260, ...(props.width ? { width: props.width, justifyContent: "space-between" } : {}) }}
      class={`shrink-0 gap-2 ${shell()}`}
    >
      <If when={props.icon}>{props.icon}</If>
      <Text
        class={`min-w-0 shrink text-[13px] ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.value}
      </Text>
      <Icon name={look() === "button" ? "chevrons-up-down" : "chevron-down"} size={13} tone="muted" strokeWidth={2.2} />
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
export const TOOLBAR_ICON_STROKE = 2.25;
const TOOLBAR_PLUS = { size: 22, strokeWidth: 1.85 };
const toolbarGlyph = (icon: string) => (icon === "plus" ? TOOLBAR_PLUS : { size: TOOLBAR_ICON_SIZE, strokeWidth: TOOLBAR_ICON_STROKE });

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
        style={{ width: dim() - 6, height: dim() - 6 }}
      >
        <Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" />
      </View>
    </Button>
  );
}

export function GlassIconButton(props: {
  icon: string;
  accessibilityLabel: string;
  active?: boolean;
  testID?: string;
  onPress?: () => void;
  menu?: () => MenuItems;
}) {
  let view: ViewRef | undefined;
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      ref={(r: ViewRef) => {
        view = r;
      }}
      onPress={() => pressOrMenu(props, view)}
      class={`h-8 w-8 rounded-full items-center justify-center active:bg-foreground/[0.14] shrink-0 ${props.active ? FILL.selected : FILL.idle}`}
    >
      <Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" />
    </Button>
  );
}

export function GlassPillGroup(props: { children?: JSX.Element; class?: string }) {
  return (
    <View
      style={glassCapsuleStyle}
      class={`h-9 flex-row items-center gap-0.5 px-1 ${surfaceShellClass("capsule")} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export type SettingsBadgeTone =
  | "slate"
  | "blue"
  | "green"
  | "amber"
  | "purple"
  | "indigo"
  | "rose"
  | "teal";

const BADGE_BG: Record<SettingsBadgeTone, { light: string; dark: string }> = {
  slate: { light: "#6e6e73", dark: "#636366" },
  blue: { light: "#0a84ff", dark: "#0a84ff" },
  green: { light: "#30b95a", dark: "#30d158" },
  amber: { light: "#e58a00", dark: "#ff9f0a" },
  purple: { light: "#9b51e0", dark: "#bf5af2" },
  indigo: { light: "#5856d6", dark: "#5e5ce6" },
  rose: { light: "#e0485e", dark: "#ff375f" },
  teal: { light: "#15a3b0", dark: "#40cbe0" },
};

export function SettingsIconBadge(props: {
  icon: string;
  tone?: SettingsBadgeTone;
  size?: number;
}) {
  const s = () => props.size ?? 24;
  const radius = () => Math.round(s() * 0.28);
  const iconSize = () => Math.round(s() * 0.58);
  const bg = () => {
    const t = BADGE_BG[props.tone ?? "slate"];
    return colorScheme() === "dark" ? t.dark : t.light;
  };
  return (
    <View
      class="items-center justify-center shrink-0"
      style={{
        width: s(),
        height: s(),
        borderRadius: radius(),
        borderCurve: "continuous",
        backgroundColor: bg(),
      }}
    >
      <Icon name={props.icon} size={iconSize()} color="#ffffff" strokeWidth={2.1} />
    </View>
  );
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
      class={`h-9 flex-row items-center px-0.5 ${surfaceShellClass("capsule")}`}
    >
      <Button
        testID="settings-history-back"
        accessibilityLabel="后退"
        disabled={!props.canBack}
        onPressDown={props.onBack}
        class={`h-8 w-8 rounded-full items-center justify-center ${
          props.canBack ? "hover:bg-foreground/[0.055] active:bg-foreground/[0.14]" : "opacity-35"
        }`}
      >
        <Icon name="chevron-left" size={16.5} tone="fg" strokeWidth={1.75} />
      </Button>
      <View class="h-3.5 w-[0.5px] bg-foreground/[0.12]" />
      <Button
        testID="settings-history-forward"
        accessibilityLabel="前进"
        disabled={!props.canForward}
        onPressDown={props.onForward}
        class={`h-8 w-8 rounded-full items-center justify-center ${
          props.canForward ? "hover:bg-foreground/[0.055] active:bg-foreground/[0.14]" : "opacity-35"
        }`}
      >
        <Icon name="chevron-right" size={16.5} tone="fg" strokeWidth={1.75} />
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

export function SettingsGroup(props: { title?: string; children?: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <If when={props.title}>
        <Text class="px-3.5 text-[13px] font-medium text-foreground">{props.title}</Text>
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
  iconBadge?: JSX.Element;
  disclosure?: boolean;
  children?: JSX.Element;
}) {
  return (
    <View class="min-h-[46px] flex-row items-center gap-3 py-2 border-b-[0.5px] border-hairline last:border-b-0">
      <If when={props.iconBadge}>{props.iconBadge}</If>
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="text-[13px] font-normal text-foreground">{props.label}</Text>
        <If when={props.description}>
          <Text class="text-[12px] text-muted-foreground">{props.description}</Text>
        </If>
      </View>
      <View class="shrink-0 max-w-[60%] flex-row items-center gap-1.5 justify-end">
        {props.children}
        <If when={props.disclosure}>
          <Icon name="chevron-right" size={13} tone="muted" />
        </If>
      </View>
    </View>
  );
}

export function SegmentedControl(props: {
  value: string;
  options: readonly { id: string; label: string }[];
  testIDPrefix?: string;
  onChange: (id: string) => void;
}) {
  return (
    <View class="h-7 flex-row items-center gap-0.5">
      <Each of={props.options} key={(o) => o.id}>
        {(opt) => (
          <SegmentButton
            testID={props.testIDPrefix ? `${props.testIDPrefix}-${opt().id}` : undefined}
            label={opt().label}
            selected={props.value === opt().id}
            onPressDown={() => props.onChange(opt().id)}
          />
        )}
      </Each>
    </View>
  );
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
          class={`${props.subtitle ? "text-[13px] font-medium" : "text-[13px]"} ${props.active ? "font-medium text-sidebar-accent-foreground" : "text-foreground"}`}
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

  const ringSvgUri = () => {
    const track = token("muted-foreground");
    const arc = nearCompaction() ? token("status-waiting") : token("foreground");
    const filled =
      pct() > 0
        ? `<circle cx="9" cy="9" r="7" stroke="${arc}" pathLength="100" stroke-dasharray="${pct()} 100" stroke-linecap="round" transform="rotate(-90 9 9)"/>`
        : "";
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" fill="none" stroke-width="2"><circle cx="9" cy="9" r="7" stroke="${track}" opacity="0.3"/>${filled}</svg>`,
    )}`;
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
          <Image src={ringSvgUri()} style={{ width: 18, height: 18 }} />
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
