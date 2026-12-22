import type { ContextMenuEvent, JSX, ViewStyle } from "nsh";
import { colorScheme, effect, Image, platform, signal, Text, token, View } from "nsh";
import type { ViewRef } from "nsh";
import { currentWindow, Menu, type MenuItem, type WindowRef } from "nsh/desktop";
import { Button } from "nsh/base";
import type { CairnContextUsage } from "../api/types";
import { formatCompactTokens, type SystemEventView } from "../lib/format";
import {
  computeAnchoredOrigin,
  FloatingSurface,
  FloatingWindow,
  NativePressButton,
  shouldMovePopup,
} from "./floating-primitives";
import { EngineMark, hasEngineMark, Icon } from "./icons";
import { SURFACE_PRESETS } from "./surface-tokens";

export { NativePressButton };

export type Tone = "neutral" | "accent" | "running" | "waiting" | "done" | "error";

const isMac = platform.os === "macos";

export const glassCapsuleStyle: ViewStyle = SURFACE_PRESETS.capsule;

export const glassTrackStyle: ViewStyle = isMac
  ? {
      glassEffect: "regular",
      borderRadius: 999,
    }
  : {
      borderRadius: 999,
    };

export const glassCardStyle: ViewStyle = SURFACE_PRESETS.popover;

export const glassPanelStyle: ViewStyle = SURFACE_PRESETS.popover;

export function KeyCap(props: { label: string }) {
  return (
    <View class="h-[18px] min-w-[18px] rounded-[5px] border border-hairline bg-glass-pill px-1 items-center justify-center shrink-0">
      <Text class="text-[11px] font-medium text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export function MacButton(props: {
  label: string;
  variant?: "default" | "primary" | "accent" | "subtle";
  size?: "sm" | "md";
  disabled?: boolean;
  testID?: string;
  class?: string;
  onPress: () => void;
}) {
  const h = () => (props.size === "sm" ? "h-7 px-3" : "h-8 px-4");
  const skin = () => {
    switch (props.variant ?? "default") {
      case "primary":
        return "bg-primary border-primary hover:bg-primary/90 active:bg-primary/75";
      case "accent":
        return "bg-accent border-accent hover:bg-accent/90 active:bg-accent/75";
      case "subtle":
        return "bg-transparent border-transparent hover:bg-glass-pill active:bg-foreground/15";
      default:
        return "bg-button border-button-border shadow-sm active:bg-button-active";
    }
  };
  const textTone = () => {
    switch (props.variant ?? "default") {
      case "primary":
        return "text-primary-foreground";
      case "accent":
        return "text-accent-foreground";
      default:
        return "text-foreground";
    }
  };
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`${h()} rounded-[7px] border-[0.5px] items-center justify-center ${skin()} ${props.class ?? ""}`}
    >
      <Text class={`text-[13px] font-medium ${textTone()}`} style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </Button>
  );
}

export function StatusDot(props: { tone: Tone; size?: number }) {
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
  return <View class={`rounded-full shrink-0 ${bg()}`} style={{ width: s(), height: s() }} />;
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

const glassSurfaceClass = isMac
  ? "bg-transparent hover:bg-sidebar-accent/40 active:bg-foreground/15"
  : "border border-glass-border bg-glass-surface hover:bg-sidebar-accent/70 active:bg-foreground/15";

export const TOOLBAR_ICON_SIZE = 18;
export const TOOLBAR_ICON_STROKE = 2.25;

export function GlassCircleButton(props: {
  icon: string;
  accessibilityLabel: string;
  size?: number;
  active?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  const dim = () => props.size ?? 36;
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      style={{ ...glassCapsuleStyle, width: dim(), height: dim() }}
      class={`items-center justify-center shrink-0 transition-all duration-150 ${
        props.active ? "bg-sidebar-accent/65" : glassSurfaceClass
      }`}
    >
      <Icon name={props.icon} size={TOOLBAR_ICON_SIZE} strokeWidth={TOOLBAR_ICON_STROKE} tone="fg" />
    </Button>
  );
}

export function GlassIconButton(props: {
  icon: string;
  accessibilityLabel: string;
  active?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`h-8 w-8 rounded-full items-center justify-center active:bg-foreground/15 transition-colors duration-100 shrink-0 ${
        props.active ? "bg-sidebar-accent/80" : "hover:bg-sidebar-accent/55"
      }`}
    >
      <Icon name={props.icon} size={TOOLBAR_ICON_SIZE} strokeWidth={TOOLBAR_ICON_STROKE} tone="fg" />
    </Button>
  );
}

export function GlassPillGroup(props: { children?: JSX.Element; class?: string }) {
  const surfaceClass = isMac ? "bg-transparent" : "border border-glass-border bg-glass-surface";
  return (
    <View
      style={glassCapsuleStyle}
      class={`h-9 flex-row items-center gap-0.5 px-1 ${surfaceClass} ${props.class ?? ""}`}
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
      <Icon name={props.icon} size={iconSize()} tone="primary-fg" strokeWidth={2.1} />
    </View>
  );
}

export function SettingsHeroCard(props: {
  icon: string;
  tone?: SettingsBadgeTone;
  title: string;
  description: string;
  trailing?: JSX.Element;
}) {
  return (
    <View
      class="rounded-[16px] border-[0.5px] border-hairline bg-card px-5 py-4 flex-row items-center gap-4"
      style={{ borderCurve: "continuous" }}
    >
      <SettingsIconBadge icon={props.icon} tone={props.tone} size={44} />
      <View class="flex-1 min-w-0 gap-1">
        <Text class="text-[16px] font-semibold text-foreground leading-[22px]">
          {props.title}
        </Text>
        <Text class="text-[12px] text-muted-foreground leading-[16px]">
          {props.description}
        </Text>
      </View>
      <If when={props.trailing}>
        <View class="shrink-0">{props.trailing}</View>
      </If>
    </View>
  );
}

export function NavHistoryPill(props: {
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
}) {
  const surfaceClass = isMac ? "bg-transparent" : "border border-glass-border bg-glass-surface";
  return (
    <View
      testID="settings-history-pill"
      style={SURFACE_PRESETS.navPill}
      class={`h-8 flex-row items-center px-0.5 ${surfaceClass}`}
    >
      <Button
        testID="settings-history-back"
        accessibilityLabel="后退"
        disabled={!props.canBack}
        onPressDown={props.onBack}
        class={`h-7 w-8 rounded-full items-center justify-center ${
          props.canBack ? "hover:bg-foreground/[0.06] active:bg-foreground/[0.12]" : "opacity-35"
        }`}
      >
        <Icon name="chevron-left" size={14} tone="fg" strokeWidth={2.2} />
      </Button>
      <View class="h-3.5 w-[0.5px] bg-foreground/[0.12]" />
      <Button
        testID="settings-history-forward"
        accessibilityLabel="前进"
        disabled={!props.canForward}
        onPressDown={props.onForward}
        class={`h-7 w-8 rounded-full items-center justify-center ${
          props.canForward ? "hover:bg-foreground/[0.06] active:bg-foreground/[0.12]" : "opacity-35"
        }`}
      >
        <Icon name="chevron-right" size={14} tone="fg" strokeWidth={2.2} />
      </Button>
    </View>
  );
}

export function PopoverPrimaryPill(props: {
  label: string;
  icon?: string;
  disabled?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-9 w-full rounded-full bg-primary flex-row items-center justify-center gap-1.5 px-4 ${
        props.disabled ? "opacity-45" : "hover:bg-primary/90 active:bg-primary/75"
      }`}
    >
      <If when={props.icon}>
        <Icon name={props.icon!} size={14} tone="primary-fg" strokeWidth={2.1} />
      </If>
      <Text class="text-[13px] font-medium text-primary-foreground" style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </Button>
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
        <Text class="px-1.5 text-[12px] font-medium text-muted-foreground">{props.title}</Text>
      </If>
      <View
        class="rounded-[16px] border-[0.5px] border-hairline bg-card px-4 overflow-hidden"
        style={{ borderCurve: "continuous" }}
      >
        {props.children}
      </View>
    </View>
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
    <View
      class="h-7 flex-row rounded-[9px] bg-foreground/[0.06] p-[2px] gap-0.5"
      style={{ borderCurve: "continuous" }}
    >
      <Each of={props.options} key={(o) => o.id}>
        {(opt) => (
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-${opt().id}` : undefined}
            selected={props.value === opt().id}
            onPressDown={() => props.onChange(opt().id)}
            onPress={() => props.onChange(opt().id)}
            style={{ borderCurve: "continuous" }}
            class={`h-6 px-2.5 rounded-[7px] items-center justify-center ${
              props.value === opt().id
                ? "bg-background border-[0.5px] border-foreground/[0.09] shadow-xs"
                : "border-[0.5px] border-transparent hover:bg-foreground/[0.04]"
            }`}
          >
            <Text class={`text-[12px] ${props.value === opt().id ? "font-medium text-foreground" : "text-muted-foreground"}`}>
              {opt().label}
            </Text>
          </Button>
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
    <Button
      testID={props.testID}
      onPressDown={props.onPress}
      onPress={props.onPress}
      onContextMenu={props.onContextMenu}
      class={`flex-row items-center gap-1.5 rounded-lg pr-2 pl-1 ${
        props.active ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/55"
      }`}
    >
      <Image src={treeConnectorUri(props.isLast, height())} style={{ width: 20, height: height() }} />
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
  );
}

export function SystemEventPill(props: { event: SystemEventView }) {
  const expanded = signal(false);
  return (
    <View class="w-full max-w-[680px] gap-1.5">
      <Button
        testID={`system-event-${props.event.kind}`}
        onPress={() => expanded.update((v) => !v)}
        class="self-start flex-row items-center gap-2 rounded-lg border border-hairline bg-muted/60 px-2.5 py-1 hover:bg-muted transition-colors"
      >
        <StatusDot tone={props.event.tone} size={6} />
        <Text class="text-[13px] text-muted-foreground">{props.event.label}</Text>
        <Icon name={expanded() ? "chevron-down" : "chevron-right"} size={14} tone="muted" />
      </Button>
      <If when={expanded()}>
        <View class="rounded-lg border border-hairline bg-card/70 px-3 py-2 gap-1.5">
          <Text class="text-[13px] text-foreground">{props.event.detail}</Text>
          <Text class="text-[12px] text-muted-foreground font-mono">{props.event.raw}</Text>
        </View>
      </If>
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
    const size = 24;
    const stroke = 2.8;
    const r = (size - stroke) / 2;
    const c = size / 2;
    const p = Math.max(0, Math.min(100, pct()));
    const arcColor = nearCompaction() ? token("status-waiting") : token("muted-foreground");
    const trackColor = token("muted-foreground");
    let tick = "";
    if (compactAt() > 0 && maxWin() > 0 && compactAt() < maxWin()) {
      const angle = (compactAt() / maxWin()) * Math.PI * 2 - Math.PI / 2;
      const x1 = (c + (r - 2.6) * Math.cos(angle)).toFixed(2);
      const y1 = (c + (r - 2.6) * Math.sin(angle)).toFixed(2);
      const x2 = (c + (r + 2.6) * Math.cos(angle)).toFixed(2);
      const y2 = (c + (r + 2.6) * Math.sin(angle)).toFixed(2);
      tick = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${trackColor}" stroke-width="1.6" stroke-linecap="round"/>`;
    }
    const arc =
      p > 0
        ? `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${arcColor}" stroke-width="${stroke}" stroke-linecap="round" pathLength="100" stroke-dasharray="${p} 100" transform="rotate(-90 ${c} ${c})"/>`
        : "";
    return `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${trackColor}" stroke-width="${stroke}" opacity="0.28"/>${arc}${tick}</svg>`,
    )}`;
  };

  return (
    <NativeMenuButton
      testID="context-ring-trigger"
      accessibilityLabel={`上下文已用 ${pct()}%（${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}）`}
      items={() => [
        { label: `上下文用量 ${pct()}%`, disabled: true },
        {
          label:
            maxWin() > 0
              ? `已用 ${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}`
              : "等待服务端上报上下文用量",
          disabled: true,
        },
        compactAt() > 0 && { label: `${formatCompactTokens(compactAt())} 时自动无感压缩`, disabled: true },
      ]}
      zoom={props.zoom}
      above
      class="h-[30px] rounded-full px-1.5 flex-row items-center gap-1 hover:bg-foreground/[0.06] active:bg-foreground/[0.12] shrink-0"
    >
      <Image src={ringSvgUri()} style={{ width: 16, height: 16 }} />
      <If when={nearCompaction()}>
        <Text class="text-[12px] font-medium text-status-waiting">{pct()}%</Text>
      </If>
    </NativeMenuButton>
  );
}

export const composerSurfaceStyle: ViewStyle = { borderRadius: 22, borderCurve: "continuous" };

export const composerSurfaceClass =
  "border border-glass-border bg-composer-bg/95 shadow-md";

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
      onPress={() => void popupMenuAt(view, props.items(), { zoom: props.zoom, above: props.above })}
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
        {({ phase }) => (
          <FloatingSurface
            preset="popover"
            testID={phase === "open" ? props.testID : undefined}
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
        )}
      </FloatingWindow>
    </>
  );
}
