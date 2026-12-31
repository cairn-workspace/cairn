import { InlineActionFeedback } from "./feedback";
import type { PopupItems } from "../lib/popup-menu";
import { MenuButton } from "./menu-button";
import { LITERAL_TEXT } from "./literal-text";
import { isPhone } from "../lib/phone";
import { cleanup, effect, type InputRef, type JSX, keymap, openUrl, reduceMotion, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { animateLayout } from "../lib/animate-layout";
import { showToast } from "../lib/toast";
import { Button, Input, Switch } from "nsh/base";
import { BrandMark, Icon } from "./icons";
import { Spinner } from "./loading";
import { KeyCaps } from "./key-cap";
import { NativeTooltip } from "./native-tooltip";
import { CONTROL_FILL, TOOLBAR_ICON_SIZE } from "./primitives";
import { AppScroll } from "./app-scroll";
import { type Edge, MASK, topFootMask } from "./scroll-edge";
import { AppSheet } from "./app-sheet";
import { SWITCH_THUMB_SHADOW } from "./surface-tokens";
import { hasNativeControls, NativeSwitch } from "./native-controls";
import { dimmedBehind } from "./app-focus";
import { GlassFill } from "./glass-fill";
import { FILL, HOVER_FADE, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

function EscapeKey(props: { onEscape: () => void }) {
  cleanup(keymap.bind({ escape: props.onEscape }, { when: "always", overFocused: true }));
  return null;
}

export function HeaderSearch(props: {
  testID: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  const open = signal(props.value.length > 0);
  let input: InputRef | undefined;
  const show = (next: boolean) => {
    animateLayout("ease");
    open.set(next);
  };
  const expand = () => {
    show(true);
    queueMicrotask(() => input?.focus());
  };
  const collapse = () => {
    if (props.value.trim().length === 0) show(false);
  };
  return (
    <View
      testID={props.testID}
      role="search"
      style={{
        ...SURFACE_PRESETS.capsule,
        width: open() ? 220 : 36,
      }}
      class={`h-9 shrink-0 flex-row items-center ${open() && props.value.length === 0 ? "pr-2.5" : ""} ${surfaceShellClass("capsule")}`}
    >
      <GlassFill corner={999} />
      <Button
        testID={`${props.testID}-open`}
        accessibilityLabel={t("ui.settingsParts.search")}
        onPress={expand}
        class="group h-9 w-9 shrink-0 items-center justify-center rounded-full"
      >
        <View
          class={`h-7 w-7 items-center justify-center rounded-full ${
            open() ? "" : `${HOVER_FADE} group-hover:bg-foreground/[0.055] group-active:bg-foreground/[0.14]`
          }`}
        >
          <If when={!open()} else={<Icon name="search" size={16} tone="muted" />}>
            <View class={dimmedBehind()}>
              <Icon name="search" size={TOOLBAR_ICON_SIZE} tone="fg" />
            </View>
          </If>
        </View>
      </Button>
      <If when={open()}>
        <EscapeKey
          onEscape={() => {
            props.onChange("");
            show(false);
          }}
        />
        <Input
          ref={(ref) => {
            input = ref ?? undefined;
          }}
          {...LITERAL_TEXT} testID={`${props.testID}-input`}
          autoFocus
          value={props.value}
          placeholder={props.placeholder}
          onChange={(e) => props.onChange(e.value)}
          onBlur={collapse}
          class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
        />
        <If when={props.value.length > 0}>
          <Button
            testID={`${props.testID}-clear`}
            accessibilityLabel={t("ui.searchField.clear")}
            onPress={() => {
              props.onChange("");
              input?.focus();
            }}
            class="mr-2 ml-1 h-5 w-5 shrink-0 items-center justify-center rounded-full opacity-70 hover:opacity-100"
          >
            <Icon name="clear" />
          </Button>
        </If>
      </If>
    </View>
  );
}

interface ToggleProps {
  testID?: string;
  checked: boolean;
  accessibilityLabel: string;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

function DrawnSwitch(props: ToggleProps) {
  return (
    <Switch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={() => props.onChange(!props.checked)}
      class={`h-[18px] w-[34px] shrink-0 rounded-full p-[2px] ${props.checked ? "bg-switch-on" : "bg-foreground/[0.16]"} ${
        props.disabled ? "opacity-50" : ""
      }`}
    >
      <View
        class="h-[14px] w-[19px] rounded-full bg-white"
        style={{
          transform: `translateX(${props.checked ? 11 : 0}px)`,
          transitionProperty: "transform",
          transitionDuration: reduceMotion() ? "0ms" : "160ms",
          boxShadow: SWITCH_THUMB_SHADOW,
        }}
      />
    </Switch>
  );
}

export function ToggleSwitch(props: ToggleProps) {
  if (!hasNativeControls) return <DrawnSwitch {...props} />;
  return (
    <NativeSwitch
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      class="h-4 w-9 shrink-0"
      checked={props.checked}
      disabled={props.disabled ?? false}
      onChange={(e) => props.onChange(e.checked)}
    />
  );
}

export function RowMenuButton(props: { testID?: string; accessibilityLabel: string; menu: () => PopupItems }) {
  return (
    <MenuButton
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      items={props.menu}
      class={`h-6 w-6 shrink-0 items-center justify-center rounded-[7px] ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Icon name="ellipsis-vertical" size={16} tone="muted" />
    </MenuButton>
  );
}

export function SheetButton(props: {
  testID: string;
  label: string;
  primary?: boolean;
  busy?: boolean;
  disabled?: boolean;
  keys?: readonly string[];
  onPress: () => void;
}) {
  const live = () => props.primary && (!props.disabled || props.busy);
  const chip = () => (isPhone && !props.busy ? undefined : props.keys);
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled || props.busy}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${isPhone ? "h-[42px]" : "h-[30px]"} flex-row items-center gap-2 rounded-full ${chip() ? "pl-3.5 pr-[5px]" : "px-3.5"} ${
        live()
          ? `${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`
          : props.disabled
            ? "bg-foreground/[0.05]"
            : CONTROL_FILL
      }`}
    >
      <Text class={`text-[13px] font-medium ${live() ? "text-primary-foreground" : props.disabled ? "text-muted-foreground" : "text-foreground"}`}>
        {props.label}
      </Text>
      <If when={chip()}>
        {(shown) => (
          <View class="relative items-center justify-center">
            <View style={{ opacity: props.busy ? 0 : 1 }}>
              <KeyCaps keys={shown()} tone={live() ? "primary-fg" : "muted"} />
            </View>
            <If when={props.busy}>
              <View class="absolute inset-0 items-center justify-center">
                <Spinner size={12} tone="primary-foreground" />
              </View>
            </If>
          </View>
        )}
      </If>
    </Button>
  );
}

export type SheetEnterMode = "ack" | "submit" | "multiline";

function ConfirmKey(props: { mode?: SheetEnterMode; onConfirm: () => void }) {
  effect(() => {
    const mode = props.mode ?? "multiline";
    const bindings: Record<string, () => void> =
      mode === "multiline"
        ? { "mod+enter": props.onConfirm }
        : { enter: props.onConfirm, "mod+enter": props.onConfirm };
    cleanup(keymap.bind(bindings, { when: "always", overFocused: true }));
  });
  return null;
}

export function SheetFooter(props: {
  testID: string;
  leading?: JSX.Element;
  confirm?: string;
  enterMode?: SheetEnterMode;
  busy?: boolean;
  disabled?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
}) {
  const keys = () => ((props.enterMode ?? "multiline") === "multiline" ? ["⌘", "↵"] : ["↵"]);
  return (
    <View class="flex-row items-center justify-end gap-2 pt-5">
      <If when={props.confirm}>
        <ConfirmKey
          mode={props.enterMode}
          onConfirm={() => {
            if (!props.disabled && !props.busy) props.onConfirm?.();
          }}
        />
      </If>
      <If when={props.leading}>
        <View class="min-w-0 flex-1 flex-row items-center">{props.leading}</View>
      </If>
      <If when={props.onCancel}>
        <SheetButton testID={`${props.testID}-cancel`} label={t("ui.settingsParts.cancel")} onPress={() => props.onCancel?.()} />
      </If>
      <If when={props.confirm}>
        <SheetButton
          testID={`${props.testID}-confirm`}
          label={props.confirm ?? ""}
          primary
          keys={keys()}
          busy={props.busy}
          disabled={props.disabled && !props.busy}
          onPress={() => props.onConfirm?.()}
        />
      </If>
    </View>
  );
}

const SHEET_INSET = 20;
const HEADER_HEIGHT = 40;
const ACTIONS_HEIGHT = 50;
const SHEET_TOP_MASK: Edge = { height: HEADER_HEIGHT + 28, middle: MASK.middle, through: MASK.through };

function ListUnderActions(props: { testID: string; height: number; actions?: JSX.Element; children?: JSX.Element }) {
  const offset = signal(0);
  const extent = signal(0);
  const viewHeight = signal(props.height + HEADER_HEIGHT + SHEET_INSET);
  const below = () => Math.max(0, extent() - viewHeight() - offset());
  return (
    <View
      class="relative"
      style={{
        height: props.height + HEADER_HEIGHT + SHEET_INSET,
        marginTop: -HEADER_HEIGHT,
        marginBottom: -SHEET_INSET,
      }}
    >
      <AppScroll
        testID={`${props.testID}-list`}
        class="flex-1"
        scrollbarInset={{ top: HEADER_HEIGHT, bottom: ACTIONS_HEIGHT }}
        style={{ maskImage: topFootMask(offset(), SHEET_TOP_MASK, below(), ACTIONS_HEIGHT, viewHeight()) }}
        onLayout={(e) => {
          const next = e.bounds.size.height;
          if (next > 0 && viewHeight() !== next) viewHeight.set(next);
        }}
        onScroll={(e) => {
          extent.set(e.contentSize.height);
          if (e.size.height > 0) viewHeight.set(e.size.height);
          offset.set(e.offset.y);
        }}
      >
        <View
          class="gap-4 pr-1"
          style={{ paddingTop: HEADER_HEIGHT, paddingBottom: ACTIONS_HEIGHT + 12 }}
          onLayout={(e) => {
            const next = e.bounds.size.height;
            if (extent() !== next) extent.set(next);
          }}
        >
          {props.children}
        </View>
      </AppScroll>
      <If when={props.actions}>
        <View
          testID={`${props.testID}-footer`}
          class="flex-row items-center justify-end gap-2"
          style={{ position: "absolute", right: 0, bottom: SHEET_INSET, zIndex: 1 }}
        >
          {props.actions}
        </View>
      </If>
    </View>
  );
}

export function FormSheet(props: {
  testID: string;
  open: boolean;
  icon?: JSX.Element;
  title: string;
  named?: boolean;
  headerAccessory?: JSX.Element;
  width?: number;
  glass?: boolean;
  closeOnBackdropPress?: boolean;
  confirm?: string;
  enterMode?: SheetEnterMode;
  busy?: boolean;
  disabled?: boolean;
  error?: string | null;
  onDismissError?: () => void;
  onRetryError?: () => void;
  retryErrorLabel?: string;
  settled?: boolean;
  ownFooter?: boolean;
  onConfirm?: () => void;
  onEscape?: () => void;
  onClose: () => void;
  footer?: JSX.Element;
  actions?: JSX.Element;
  listHeight?: number;
  children?: JSX.Element;
}) {
  return (
    <AppSheet
      testID={props.testID}
      open={props.open}
      label={props.title}
      width={props.width}
      glass={props.glass}
      keepOnBackdropPress={!props.closeOnBackdropPress}
      onEscape={props.onEscape}
      onClose={props.onClose}
    >
      <View class="flex-row items-center gap-3 pb-4" style={props.listHeight ? { zIndex: 1 } : undefined}>
        <If when={props.icon}>{props.icon}</If>
        <Text class={`flex-1 text-[16px] ${props.named ? "text-foreground" : "text-muted-foreground"}`}>{props.title}</Text>
        <If when={props.headerAccessory}>{props.headerAccessory}</If>
      </View>
      <If when={props.listHeight} else={props.children}>
        {(height) => (
          <ListUnderActions testID={props.testID} height={height()} actions={props.actions}>
            {props.children}
          </ListUnderActions>
        )}
      </If>
      <If when={props.error !== undefined}>
        <View class="mt-3 h-[40px] justify-center">
          <InlineActionFeedback
            compact
            slotHeight={40}
            testID={props.testID}
            pending={false}
            error={props.error ?? null}
            onRetry={props.onRetryError}
            retryLabel={props.retryErrorLabel}
            onDismiss={props.onDismissError}
          />
        </View>
      </If>
      <If when={props.open && (props.actions || props.ownFooter) && props.enterMode && props.onConfirm}>
        <ConfirmKey
          mode={props.enterMode}
          onConfirm={() => {
            if (props.open && !props.disabled && !props.busy) props.onConfirm?.();
          }}
        />
      </If>
      <If when={props.actions && !props.listHeight}>
        <View class="flex-row items-center justify-end gap-2 pt-5">{props.actions}</View>
      </If>
      <If when={!props.actions && !props.ownFooter}>
        <SheetFooter
          testID={props.testID}
          leading={props.footer}
          confirm={props.confirm}
          enterMode={props.enterMode}
          busy={props.busy}
          disabled={props.disabled}
          onConfirm={props.onConfirm}
          onCancel={props.settled ? undefined : props.onClose}
        />
      </If>
    </AppSheet>
  );
}

export function SheetRow(props: { label: string; hint?: string; children?: JSX.Element }) {
  return (
    <View class={`min-h-[52px] flex-row items-center border-b-[0.5px] border-hairline py-2 last:border-b-0 ${isPhone ? "flex-wrap gap-x-4 gap-y-2" : "gap-4"}`}>
      <View class={`flex-1 gap-0.5 ${isPhone ? "min-w-[128px]" : "min-w-0"}`}>
        <Text class="text-[13px] text-foreground">{props.label}</Text>
        <If when={props.hint}>
          <Text class="text-[12px] text-muted-foreground">{props.hint}</Text>
        </If>
      </View>
      {props.children}
    </View>
  );
}

export function SheetHeading(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="min-h-[30px] flex-row items-center justify-between px-3.5 pb-1.5 pt-4">
      <Text class="text-[13px] text-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

export function SheetChoice(props: { testID: string; label: string; hint: string; selected: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      role="radio"
      accessibilityLabel={props.label}
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class="min-h-[56px] flex-row items-center gap-4 border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
    >
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] text-foreground">{props.label}</Text>
        <Text class="text-[12px] text-muted-foreground">{props.hint}</Text>
      </View>
      <View class={`h-[18px] w-[18px] items-center justify-center rounded-full ${props.selected ? "bg-primary" : "border border-foreground/[0.28]"}`}>
        <If when={props.selected}>
          <Icon name="check" size={12} tone="primary-fg" />
        </If>
      </View>
    </Button>
  );
}

export function SheetCard(props: { children?: JSX.Element }) {
  return (
    <View class="overflow-hidden rounded-[12px] bg-card px-3.5" style={{ borderCurve: "continuous" }}>
      {props.children}
    </View>
  );
}

export function CardGrid(props: { children?: JSX.Element }) {
  return (
    <View class="flex-row flex-wrap overflow-hidden rounded-[16px] bg-card px-3.5" style={{ borderCurve: "continuous" }}>
      {props.children}
    </View>
  );
}

export function gridCellClass(index: number, count: number): string {
  const lastRow = index >= count - (count % 2 === 0 ? 2 : 1);
  return `${index % 2 === 0 ? "border-r-[0.5px] pr-3" : "pl-3"} ${lastRow ? "" : "border-b-[0.5px]"} border-hairline`;
}

export function GithubLinkButton(props: {
  url: string;
  label: string;
  testID: string;
  tooltipTestID?: string;
  onError?: () => void;
}) {
  const openExternal = () => {
    void openUrl(props.url).catch(() => {
      if (props.onError) props.onError();
      else showToast(t("ui.settingsParts.openLinkFailed"));
    });
  };
  return (
    <NativeTooltip text={props.label} placement="top" testID={props.tooltipTestID ?? `tooltip-${props.testID}`}>
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        onPress={openExternal}
        class={`h-[30px] flex-row items-center gap-1 rounded-full px-2.5 ${CONTROL_FILL}`}
      >
        <BrandMark vendor="github" size={14} />
        <Icon name="external-link" size={12} tone="muted" />
      </Button>
    </NativeTooltip>
  );
}

export function SectionHeader(props: { title: string; detail?: string; action?: { label: string; testID?: string; onPress: () => void } }) {
  return (
    <View class="flex-row items-center justify-between px-3.5 pb-1.5">
      <View class="gap-0.5">
        <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
        <If when={props.detail}>
          <Text class="text-[12px] text-muted-foreground">{props.detail}</Text>
        </If>
      </View>
      <If when={props.action}>
        {(action) => (
          <Button
            testID={action().testID}
            onPress={() => action().onPress()}
            class={`-my-1 -mr-1.5 h-6 flex-row items-center gap-1 rounded-[7px] px-1.5 ${FILL.idle}`}
          >
            <Text class="text-[12px] text-foreground">{action().label}</Text>
            <Icon name="chevron-right" size={16} tone="fg" />
          </Button>
        )}
      </If>
    </View>
  );
}
