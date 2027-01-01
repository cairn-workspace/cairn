import type { AnimatedValue, ContextMenuEvent, JSX, ViewRef, ViewStyle } from "nsh";
import { usesMacWindowChrome } from "../lib/platform/index";
import { Canvas, type CanvasRenderingContext2D, effect, Image, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import type {
  CairnContextUsage,
  CairnTodo,
  ContextBreakdownCategory,
  ContextBreakdownItem,
  ContextBreakdownResponse,
  ContextTurnInjection,
} from "../api/types";
import { getLocale, t } from "../i18n";
import {
  categorySwatchClass,
  formatContextPct,
  formatContextTokens,
  localizeCategoryName,
  localizeInjectionPartLabel,
  partitionBreakdown,
} from "../lib/context-breakdown";
import { formatCompactTokens } from "../lib/format";
import { isPhone } from "../lib/phone";
import type { PopupItems } from "../lib/popup-menu";
import {
  NativePressButton,
  type PopoverTrigger,
} from "./floating-primitives";
import { NativePopover } from "./anchored-popover";
import { NativeTooltip, type TooltipPlacement } from "./native-tooltip";
import { AppScroll } from "./app-scroll";
import { FIELD_SHELL } from "./fields";
import { FoldChevron } from "./fold-chevron";
import { dimmedBehind } from "./app-focus";
import { EngineMark, hasEngineMark, Icon, Mark, SourceMark } from "./icons";
import { Spinner } from "./loading";
import { TaskSign } from "./state-sign";
import { SegmentedControl } from "./option-row";
import { type BadgeGlyph, badgeUri } from "./badge-glyphs";
import { systemIcons, type SystemIconName } from "../lib/system-icons";
import { GlassFill } from "./glass-fill";
import { MenuButton, menuOpener } from "./menu-button";
import { FILL, HOVER_FADE, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

export { NativePopover, NativePressButton, type PopoverTrigger, SegmentedControl };

export type Tone = "neutral" | "accent" | "running" | "waiting" | "done" | "error";

const isMac = usesMacWindowChrome();

export const glassCapsuleStyle: ViewStyle = SURFACE_PRESETS.capsule;

export const glassCardStyle: ViewStyle = SURFACE_PRESETS.popover;

export const glassPanelStyle: ViewStyle = SURFACE_PRESETS.popover;

export const CONTROL_FILL = `${HOVER_FADE} bg-foreground/[0.08] hover:bg-foreground/[0.12] active:bg-foreground/[0.18]`;
const CONTROL_SHAPE = `${isPhone ? "h-[34px]" : "h-[26px]"} flex-row items-center justify-center ${isPhone ? "rounded-[10px]" : "rounded-[7px]"}`;

function pressOrMenu(props: { onPress?: () => void; menu?: () => PopupItems }, menu: ReturnType<typeof menuOpener>) {
  if (props.menu) void menu.open(props.menu());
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
  labelClass?: string;
  onPress?: () => void;
  menu?: () => PopupItems;
}) {
  const menu = menuOpener();
  const off = () => props.disabled || props.busy;
  const primary = () => props.variant === "primary" && !props.disabled;
  const skin = () => {
    if (primary()) return props.busy ? "bg-primary" : `${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`;
    return off() ? "bg-foreground/[0.05]" : CONTROL_FILL;
  };
  const tone = () => (primary() ? "text-primary-foreground" : props.disabled ? "text-muted-foreground" : "text-foreground");
  return (
    <Button
      testID={props.testID}
      disabled={off()}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      ref={menu.ref}
      onPress={() => pressOrMenu(props, menu)}
      style={{ borderCurve: "continuous" }}
      class={`relative ${CONTROL_SHAPE} px-3 ${skin()} ${props.class ?? ""}`}
    >
      <Text class={`${props.labelClass ?? "text-[13px]"} ${tone()}`} style={{ numberOfLines: 1, opacity: props.busy ? 0 : 1 }}>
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
  items: () => PopupItems;
}) {
  const look = () => props.look ?? "button";
  const shell = () => {
    if (look() === "field") return `flex-row items-center pl-3 pr-2 ${FIELD_SHELL} ${props.disabled ? "" : FILL.idle}`;
    if (look() === "plain") return `h-[30px] flex-row items-center rounded-[9px] pl-2.5 pr-2 active:bg-foreground/[0.14] ${props.disabled ? "" : FILL.idle}`;
    return `${CONTROL_SHAPE} pl-2.5 pr-1.5 ${props.disabled ? "bg-foreground/[0.05]" : CONTROL_FILL}`;
  };
  return (
    <MenuButton
      testID={props.testID}
      accessibilityLabel={`${props.accessibilityLabel}${t("core.commaSep")}${props.value}`}
      disabled={props.disabled}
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
    </MenuButton>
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
    <Text class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1 py-[1px] text-[10px] text-muted-foreground">{t("ui.primitives.local")}</Text>
  );
}

export function Tag(props: { label: string; icon?: JSX.Element; testID?: string; class?: string }) {
  if (!props.icon) {
    return (
      <Text
        testID={props.testID}
        class={`shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[11px] leading-[16px] text-muted-foreground ${props.class ?? ""}`}
        style={{ borderCurve: "continuous", numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    );
  }
  return (
    <View
      testID={props.testID}
      class={`min-w-0 shrink flex-row items-center gap-1 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] ${props.class ?? ""}`}
      style={{ borderCurve: "continuous" }}
    >
      <View class="h-[16px] shrink-0 items-center justify-center">{props.icon}</View>
      <Text class="min-w-0 shrink text-[11px] leading-[16px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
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
  loading?: boolean;
  disabled?: boolean;
  testID?: string;
  onPress?: () => void;
  menu?: () => PopupItems;
}) {
  const menu = menuOpener();
  const dim = () => props.size ?? 36;
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.loading || props.disabled}
      ref={menu.ref}
      onPress={() => pressOrMenu(props, menu)}
      style={{ ...glassCapsuleStyle, width: dim(), height: dim() }}
      class={`group items-center justify-center shrink-0 disabled:opacity-40 ${surfaceShellClass("capsule")}`}
    >
      <GlassFill corner={999} />
      <View
        class={`items-center justify-center rounded-full group-active:bg-foreground/[0.14] ${
          props.active ? FILL.selected : "group-hover:bg-foreground/[0.055]"
        }`}
        style={{ width: dim() - 8, height: dim() - 8 }}
      >
        <If when={props.loading}>
          <Spinner size={14} />
        </If>
        <If when={!props.loading}>
          <View class={dimmedBehind()}>
            <Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" />
          </View>
        </If>
      </View>
    </Button>
  );
}

export function GlassIconButton(props: {
  icon: string;
  accessibilityLabel: string;
  tooltip?: string;
  tooltipKeys?: readonly string[];
  tooltipPlacement?: TooltipPlacement;
  tooltipTestID?: string;
  active?: boolean;
  loading?: boolean;
  disabled?: boolean;
  testID?: string;
  onPress?: () => void;
  menu?: () => PopupItems;
}) {
  const menu = menuOpener();
  const btn = (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.loading || props.disabled}
      ref={menu.ref}
      onPress={() => pressOrMenu(props, menu)}
      class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center active:bg-foreground/[0.14] shrink-0 disabled:opacity-40 ${props.active ? FILL.selected : FILL.idle}`}
    >
      <If when={props.loading}><Spinner size={14} /></If>
      <If when={!props.loading}><View class={dimmedBehind()}><Icon name={props.icon} {...toolbarGlyph(props.icon)} tone="fg" /></View></If>
    </Button>
  );
  return props.tooltip ? <NativeTooltip text={props.tooltip} keys={props.tooltipKeys} placement={props.tooltipPlacement} testID={props.tooltipTestID}>{btn}</NativeTooltip> : btn;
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
  tooltip?: string;
  tooltipKeys?: readonly string[];
  tooltipPlacement?: TooltipPlacement;
  tooltipTestID?: string;
  testID: string;
  onPress: () => void;
}) {
  const btn = (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center active:bg-foreground/[0.14] shrink-0 ${FILL.idle}`}
    >
      <PanelToggleGlyph side={props.side} shown={props.shown} />
    </Button>
  );
  return props.tooltip ? <NativeTooltip text={props.tooltip} keys={props.tooltipKeys} placement={props.tooltipPlacement} testID={props.tooltipTestID}>{btn}</NativeTooltip> : btn;
}

export function GlassPillGroup(props: { children?: JSX.Element; class?: string; surfaceRef?: (ref: ViewRef) => void }) {
  return (
    <View
      ref={props.surfaceRef}
      style={glassCapsuleStyle}
      class={`h-9 flex-row items-center px-1 ${surfaceShellClass("capsule")} ${props.class ?? ""}`}
    >
      <GlassFill corner={999} />
      {props.children}
    </View>
  );
}

export const SETTINGS_BADGE_SYSTEM_ICON: Partial<Record<BadgeGlyph, SystemIconName>> = {
  settings: "settings-general",
  folder: "settings-folder",
  models: "settings-models",
  monitor: "settings-monitor",
  globe: "settings-globe",
  layers: "settings-layers",
  clock: "settings-clock",
  "bar-chart": "settings-usage",
  sliders: "settings-sliders",
  search: "settings-search",
  message: "settings-message",
  key: "settings-key",
  microphone: "settings-microphone",
  route: "settings-route",
  "file-text": "settings-file-text",
};

export function SettingsIconBadge(props: { icon: BadgeGlyph; size?: number }) {
  const side = () => props.size ?? 24;
  const src = () => {
    const nativeKey = SETTINGS_BADGE_SYSTEM_ICON[props.icon];
    return (nativeKey ? systemIcons()[nativeKey] : undefined) ?? badgeUri(props.icon);
  };
  return <Mark src={src()} style={{ width: side(), height: side(), flexShrink: 0 }} />;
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
      <GlassFill corner={999} />
      <Button
        testID="settings-history-back"
        accessibilityLabel={t("ui.primitives.back")}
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
        accessibilityLabel={t("ui.primitives.forward")}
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
      class={`relative -mx-3.5 min-h-[46px] flex-row items-center gap-3 px-3.5 py-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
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

export function treeConnectorUri(isLast: boolean, height: number): string {
  const stroke = token("tree-line");
  const mid = height / 2;
  const d = isLast ? `M 8 0 V ${mid - 6} Q 8 ${mid} 14 ${mid} H 16` : `M 8 0 V ${height} M 8 ${mid} H 16`;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 ${height}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`,
  )}`;
}

export function BranchLineRow(props: {
  isLast: boolean; todo: CairnTodo; title: string; subtitle?: string;
  active?: boolean; unread?: boolean; unreadTestID?: string;
  selectable?: boolean; selected?: boolean; selectionActive?: boolean; onToggleSelect?: () => void;
  onPress: () => void; onLongPress?: () => void; onContextMenu?: (e: ContextMenuEvent) => void; testID?: string;
}) {
  const height = () => (props.subtitle ? 52 : 32);
  const runtime = () => props.todo.execution?.runtime;
  const showCheckbox = () => Boolean(props.selected || props.selectionActive);
  return (
    <View class="flex-row items-center pl-1">
      <Image src={treeConnectorUri(props.isLast, height())} style={{ width: 20, height: height() }} />
      <View
        role="button"
        testID={props.testID}
        accessibilityLabel={props.title}
        onPressDown={props.onLongPress || props.selectable ? undefined : props.onPress}
        onPress={props.onPress}
        onLongPress={props.onLongPress}
        onContextMenu={props.onContextMenu}
        style={{ height: height() - 2, borderCurve: "continuous", cursor: "default" }}
        class={`group flex-1 min-w-0 flex-row items-center gap-2 rounded-[10px] pl-1.5 pr-2 ${
          props.selected
            ? "bg-primary/14"
            : props.active
              ? FILL.selected
              : `${HOVER_FADE} hover:bg-foreground/[0.085] active:bg-foreground/[0.14]`
        }`}
      >
        <View class="h-4 w-4 shrink-0 items-center justify-center">
          <If when={hasEngineMark(runtime())}>
            <EngineMark runtime={runtime()} size={15} />
          </If>
          <If when={!hasEngineMark(runtime()) && Boolean(props.todo.execution?.provider)}>
            <SourceMark provider={props.todo.execution?.provider} size={15} />
          </If>
          <If when={!hasEngineMark(runtime()) && !props.todo.execution?.provider}>
            <Icon name="message" size={15} tone="muted" />
          </If>
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class={`${props.subtitle || props.unread ? "text-[13px] font-medium" : "text-[13px]"} ${props.active ? "text-sidebar-accent-foreground" : "text-foreground/85"}`} style={{ numberOfLines: 1, cursor: "default" }}>{props.title}</Text>
          <If when={props.subtitle}><Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1, cursor: "default" }}>{props.subtitle}</Text></If>
        </View>
        <If when={props.unread}><View testID={props.unreadTestID} style={{ width: 6, height: 6 }} class="shrink-0 rounded-full bg-accent" /></If>
        <If when={!props.selectable}>
          <TaskSign todo={props.todo} />
        </If>
        <If when={props.selectable}>
          <View class="relative h-5 w-5 shrink-0 items-center justify-center">
            <View class={showCheckbox() ? "opacity-0" : "opacity-100 group-hover:opacity-0"}>
              <TaskSign todo={props.todo} />
            </View>
            <Button
              testID={`task-select-${props.todo.id}`}
              accessibilityLabel={t("rightPanel.selectTask")}
              onPress={() => props.onToggleSelect?.()}
              style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              class={`items-center justify-center ${showCheckbox() ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
            >
              <View
                style={{ width: 16, height: 16, borderRadius: 5, borderCurve: "continuous" }}
                class={`items-center justify-center border ${
                  props.selected
                    ? "border-primary bg-primary"
                    : "border-foreground/35 bg-panel/80 hover:border-foreground/60"
                }`}
              >
                <If when={props.selected}>
                  <Icon name="check" size={12} tone="primary-fg" />
                </If>
              </View>
            </Button>
          </View>
        </If>
      </View>
    </View>
  );
}

export function ContextRing(props: {
  context?: CairnContextUsage | null;
  zoom: number;
  breakdown?: ContextBreakdownResponse | null;
  loadBreakdown?: () => Promise<ContextBreakdownResponse | null>;
  cacheKey?: string;
  defaultOpen?: boolean;
  defaultExpandedGroups?: readonly string[];
  defaultExpandedTurns?: readonly number[];
  defaultExpandedItems?: readonly string[];
}) {
  const open = signal(props.defaultOpen ?? false);
  const fetched = signal<ContextBreakdownResponse | null>(null);
  const loading = signal(false);
  const loadError = signal(false);
  const expandedGroups = signal<ReadonlySet<string>>(new Set(props.defaultExpandedGroups ?? []));
  const expandedTurns = signal<ReadonlySet<number>>(new Set(props.defaultExpandedTurns ?? []));
  const expandedItems = signal<ReadonlySet<string>>(new Set(props.defaultExpandedItems ?? []));
  let lastFetchKey = "";
  let inflight = false;

  const activeBreakdown = () => props.breakdown ?? fetched();
  const tokens = () => activeBreakdown()?.tokens ?? props.context?.tokens ?? props.context?.used ?? 0;
  const maxWin = () => activeBreakdown()?.contextWindow ?? props.context?.contextWindow ?? props.context?.limit ?? 0;
  const compactAt = () => activeBreakdown()?.compactAt ?? props.context?.compactAt ?? 0;

  const pct = () => {
    if (activeBreakdown() === null && typeof props.context?.ratio === "number" && props.context.ratio >= 0) {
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
  const known = () => maxWin() > 0;
  const compactPct = () => (known() && compactAt() > 0 && compactAt() < maxWin() ? (compactAt() / maxWin()) * 100 : null);
  const locale = () => getLocale();
  const fmt = (n: number) => formatContextTokens(n, locale());

  const runLoad = async (force: boolean) => {
    if (props.breakdown !== undefined || !props.loadBreakdown || inflight) return;
    const key = `${props.cacheKey ?? ""}:${props.context?.tokens ?? props.context?.used ?? 0}`;
    if (!force && key === lastFetchKey && fetched() !== null) return;
    inflight = true;
    queueMicrotask(() => loading.set(true));
    loadError.set(false);
    try {
      const next = await props.loadBreakdown();
      lastFetchKey = key;
      if (next !== null) fetched.set(next);
    } catch {
      loadError.set(true);
    } finally {
      inflight = false;
      loading.set(false);
    }
  };

  effect(() => {
    const isOpen = open();
    const key = `${props.cacheKey ?? ""}:${props.context?.tokens ?? props.context?.used ?? 0}`;
    if (!isOpen || props.breakdown !== undefined || !props.loadBreakdown) return;
    if (key === lastFetchKey && fetched() !== null) return;
    queueMicrotask(() => {
      if (open()) void runLoad(true);
    });
  });

  const toggleGroup = (id: string) => {
    const next = new Set(expandedGroups());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    expandedGroups.set(next);
  };

  const toggleTurn = (turnIndex: number) => {
    const next = new Set(expandedTurns());
    if (next.has(turnIndex)) next.delete(turnIndex);
    else next.add(turnIndex);
    expandedTurns.set(next);
  };

  const toggleItem = (itemKey: string) => {
    const next = new Set(expandedItems());
    if (next.has(itemKey)) next.delete(itemKey);
    else next.add(itemKey);
    expandedItems.set(next);
  };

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

  const partitioned = () => {
    const data = activeBreakdown();
    return data ? partitionBreakdown(data, (k) => t(k)) : null;
  };

  const renderCategoryRow = (cat: ContextBreakdownCategory, isDeferred: boolean) => {
    const swatch = categorySwatchClass(cat.key, cat.kind);
    const label = localizeCategoryName(cat.key, cat.name, (k) => t(k));
    const pctText = isDeferred ? "—" : formatContextPct(cat.tokens, maxWin());
    return (
      <View class="flex-row items-center gap-2 px-1 py-[2px]">
        <View class="h-[16px] w-[16px] shrink-0 items-center justify-center">
          <View class={`h-[8px] w-[8px] rounded-[2px] ${swatch}`} />
        </View>
        <Text class="flex-1 truncate text-[12px] text-foreground">{label}</Text>
        <Text class="w-[54px] text-right font-mono text-[12px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {fmt(cat.tokens)}
        </Text>
        <Text class="w-[44px] text-right font-mono text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {pctText}
        </Text>
      </View>
    );
  };

  const renderItemRow = (groupId: string, item: ContextBreakdownItem, idx: number) => {
    const itemKey = `${groupId}:${idx}:${item.name}`;
    const hasPreview = Boolean(item.preview && item.preview.trim() !== "");
    const isExpanded = () => expandedItems().has(itemKey);
    return (
      <View class="gap-1">
        <Button
          testID={`context-item-${groupId}-${idx}`}
          disabled={!hasPreview}
          onPress={() => hasPreview && toggleItem(itemKey)}
          class={`flex-row items-center gap-2 rounded-[6px] px-1.5 py-[4px] ${hasPreview ? FILL.idle : ""}`}
        >
          <Text class="flex-1 truncate text-[11px] text-foreground">{item.name}</Text>
          <If when={Boolean(item.tag)}>
            <Text class="rounded-[4px] bg-foreground/[0.06] px-1.5 py-[1px] text-[10px] text-muted-foreground">
              {item.tag}
            </Text>
          </If>
          <If when={item.tokens > 0}>
            <Text class="font-mono text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {fmt(item.tokens)}
            </Text>
          </If>
        </Button>
        <If when={hasPreview && isExpanded()}>
          <View class="mx-1.5 mb-1 rounded-[6px] border border-foreground/[0.06] bg-foreground/[0.04] px-2.5 py-1.5">
            <Text class="font-mono text-[10px] leading-[15px] text-foreground">{item.preview}</Text>
          </View>
        </If>
      </View>
    );
  };

  const renderTurnRow = (turn: ContextTurnInjection) => {
    const isExpanded = () => expandedTurns().has(turn.turnIndex);
    return (
      <View class="gap-1">
        <Button
          testID={`context-turn-${turn.turnIndex}`}
          onPress={() => toggleTurn(turn.turnIndex)}
          class={`flex-row items-center gap-1.5 rounded-[6px] px-1.5 py-[4px] ${FILL.idle}`}
        >
          <View class="h-[14px] w-[14px] shrink-0 items-center justify-center">
            <FoldChevron open={isExpanded()} icon="forward" size={12} />
          </View>
          <Text class="text-[11px] font-medium text-foreground">
            {t("ui.context.turnLabel", { n: turn.turnIndex })}
          </Text>
          <Text class="flex-1 truncate text-[10px] text-muted-foreground">
            {turn.trigger}
          </Text>
          <If when={turn.injectedTokens > 0}>
            <Text class="font-mono text-[10px] text-brand-stripe" style={{ fontVariant: ["tabular-nums"] }}>
              {t("ui.context.injectedTokens", { tokens: fmt(turn.injectedTokens) })}
            </Text>
          </If>
          <Text class="font-mono text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {fmt(turn.totalTokens)}
          </Text>
        </Button>
        <If when={isExpanded()}>
          <View class="ml-3 gap-1.5 border-l border-foreground/[0.08] pl-2.5 pb-1">
            {turn.parts.map((part) => {
              const partLabel = localizeInjectionPartLabel(part.kind, part.label, (k) => t(k));
              const isUser = part.kind === "user_input";
              return (
                <View class="gap-1">
                  <View class="flex-row items-center gap-1.5">
                    <View class={`h-[6px] w-[6px] rounded-[2px] ${isUser ? "bg-brand-mcp" : "bg-brand-stripe"}`} />
                    <Text class="flex-1 truncate text-[11px] font-medium text-foreground">
                      {partLabel}
                    </Text>
                    <Text class="font-mono text-[10px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                      {fmt(part.tokens)}
                    </Text>
                  </View>
                  <If when={part.preview.trim() !== ""}>
                    <View class="rounded-[6px] border border-foreground/[0.06] bg-foreground/[0.04] px-2.5 py-1.5">
                      <Text class="font-mono text-[10px] leading-[15px] text-foreground">
                        {part.preview}
                      </Text>
                    </View>
                  </If>
                </View>
              );
            })}
          </View>
        </If>
      </View>
    );
  };

  return (
    <NativePopover
      testID="context-usage"
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (next) void runLoad(false);
      }}
      zoom={props.zoom}
      width={344}
      estimatedHeight={activeBreakdown() ? 470 : compactPct() === null ? 92 : 128}
      placement="top"
      align="end"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativePressButton
          testID="context-ring-trigger"
          accessibilityLabel={t("ui.primitives.contextA11y", { pct: pct(), used: formatCompactTokens(tokens()), max: formatCompactTokens(maxWin()) })}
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
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-[13px] font-semibold text-foreground">{t("ui.primitives.contextTitle")}</Text>
        </View>

        <View class="flex-row items-baseline gap-2">
          <Text class="flex-1 text-[12px] font-medium text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {known() ? t("ui.context.usedPct", { pct: pct() }) : t("ui.primitives.contextTitle")}
          </Text>
          <Text class={`text-[12px] text-muted-foreground ${known() ? "font-mono" : ""}`} style={known() ? { fontVariant: ["tabular-nums"] } : undefined}>
            {known() ? `${fmt(tokens())} / ${fmt(maxWin())}` : t("ui.primitives.contextAfterSend")}
          </Text>
        </View>

        <View class="relative h-[6px] w-full rounded-full bg-foreground/[0.08]">
          <View class="h-[6px] w-full flex-row overflow-hidden rounded-full">
            <If when={partitioned() && partitioned()!.barSegments.length > 0}>
              {partitioned()!.barSegments.map((seg) => (
                <View
                  class={`h-[6px] ${seg.swatchClass}`}
                  style={{ width: `${seg.pct}%`, minWidth: seg.pct > 0 ? 2 : 0 }}
                />
              ))}
            </If>
            <If when={!partitioned() || partitioned()!.barSegments.length === 0}>
              <View
                class={`h-[6px] rounded-full ${nearCompaction() ? "bg-status-waiting" : "bg-foreground"}`}
                style={{ width: `${pct()}%`, minWidth: pct() > 0 ? 6 : 0 }}
              />
            </If>
          </View>
          <If when={compactPct() !== null}>
            <View class="w-[2px] rounded-full bg-muted-foreground" style={{ position: "absolute", top: -3, bottom: -3, left: `${compactPct() ?? 0}%` }} />
          </If>
        </View>

        <If when={compactPct() !== null}>
          <View class="gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-[12px] text-foreground">{t("ui.context.autoCompactThreshold")}</Text>
              <Text class="rounded-[6px] bg-foreground/[0.06] px-2 py-[2px] font-mono text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {fmt(compactAt())}
              </Text>
            </View>
            <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {tokens() < compactAt() ? t("ui.primitives.contextCompactIn", { remaining: fmt(compactAt() - tokens()) }) : t("ui.primitives.contextCompactNext")}
            </Text>
          </View>
        </If>

        <If when={loading() && !activeBreakdown()}>
          <Text class="py-1 text-[11px] text-muted-foreground">{t("ui.context.loading")}</Text>
        </If>
        <If when={loadError() && !activeBreakdown()}>
          <Text class="py-1 text-[11px] text-status-error">{t("ui.context.loadFailed")}</Text>
        </If>

        <If when={partitioned()}>
          {(part) => (
            <View class="border-t border-foreground/[0.08] pt-2">
              <AppScroll style={{ maxHeight: 460 }}>
                <View class="gap-1.5 pr-4">
                  <View class="gap-0.5">
                    {part().primaryRows.map((cat) => renderCategoryRow(cat, false))}
                  </View>

                  <If when={part().deferredRows.length > 0}>
                    <View class="mt-1 gap-0.5 border-t border-foreground/[0.06] pt-1.5">
                      {part().deferredRows.map((cat) => renderCategoryRow(cat, true))}
                    </View>
                  </If>

                  <If when={part().disclosureGroups.length > 0}>
                    <View class="mt-1 gap-0.5 border-t border-foreground/[0.08] pt-1.5">
                      {part().disclosureGroups.map((group) => {
                        const groupOpen = () => expandedGroups().has(group.id);
                        return (
                          <View class="gap-0.5">
                            <Button
                              testID={`context-group-${group.id}`}
                              onPress={() => toggleGroup(group.id)}
                              class={`flex-row items-center gap-2 rounded-[6px] px-1 py-[4px] ${FILL.idle}`}
                            >
                              <View class="h-[16px] w-[16px] shrink-0 items-center justify-center">
                                <FoldChevron open={groupOpen()} icon="forward" size={15} />
                              </View>
                              <Text class="flex-1 truncate text-[12px] text-foreground">
                                {group.label}
                              </Text>
                              <Text class="font-mono text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                                {group.count}
                              </Text>
                            </Button>
                            <If when={groupOpen()}>
                              <View class="ml-2 gap-0.5 pb-1">
                                {group.kind === "turns"
                                  ? group.turns.map((turn) => renderTurnRow(turn))
                                  : group.items.map((item, idx) => renderItemRow(group.id, item, idx))}
                              </View>
                            </If>
                          </View>
                        );
                      })}
                    </View>
                  </If>
                </View>
              </AppScroll>
            </View>
          )}
        </If>
      </View>
    </NativePopover>
  );
}
