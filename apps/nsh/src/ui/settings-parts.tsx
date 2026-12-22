import { cleanup, type InputRef, type JSX, keymap, LayoutAnimation, signal, Text, View } from "nsh";
import { Button, Dialog, Input, Switch } from "nsh/base";
import { Icon } from "./icons";
import { TOOLBAR_ICON_SIZE, TOOLBAR_ICON_STROKE } from "./primitives";
import { FILL, SURFACE_PRESETS, surfaceShellClass } from "./surface-tokens";

function EscapeKey(props: { onEscape: () => void }) {
  cleanup(keymap.bind({ escape: props.onEscape }, { when: "always" }));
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
    LayoutAnimation.configureNext({
      duration: 240,
      update: { type: "easeInEaseOut" },
      create: { type: "easeOut", property: "opacity", duration: 160 },
      delete: { type: "easeIn", property: "opacity", duration: 100 },
    });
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
      class={`h-9 shrink-0 flex-row items-center overflow-hidden ${surfaceShellClass("capsule")}`}
    >
      <Button
        testID={`${props.testID}-open`}
        accessibilityLabel="搜索"
        onPress={expand}
        class={`h-9 w-9 shrink-0 items-center justify-center rounded-full ${open() ? "" : FILL.idle}`}
      >
        <Icon
          name="search"
          size={open() ? 15 : TOOLBAR_ICON_SIZE}
          strokeWidth={TOOLBAR_ICON_STROKE}
          tone={open() ? "muted" : "fg"}
        />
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
          testID={`${props.testID}-input`}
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
            accessibilityLabel="清除搜索"
            onPress={() => {
              props.onChange("");
              input?.focus();
            }}
            class="mr-2.5 h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-muted-foreground hover:bg-foreground/80"
          >
            <Icon name="close" size={8} tone="field" strokeWidth={3.2} />
          </Button>
        </If>
      </If>
    </View>
  );
}

export function ToggleSwitch(props: {
  testID?: string;
  checked: boolean;
  accessibilityLabel: string;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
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
          transitionDuration: "160ms",
          boxShadow: "0 1px 2px #00000033",
        }}
      />
    </Switch>
  );
}

export function RowMenuButton(props: { testID?: string; accessibilityLabel: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      class={`h-6 w-6 shrink-0 items-center justify-center rounded-[7px] ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Icon name="ellipsis-vertical" size={14} tone="muted" strokeWidth={2.4} />
    </Button>
  );
}

export function FormSheet(props: {
  testID: string;
  open: boolean;
  icon: JSX.Element;
  title: string;
  width?: number;
  confirm: string;
  busy?: boolean;
  disabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: JSX.Element;
}) {
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      animation="fade"
      accessibilityLabel={props.title}
      closeOnBackdropPress={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/20"
      style={{
        width: props.width ?? 520,
        borderRadius: 22,
        borderCurve: "continuous",
        boxShadow: "0 0 0 0.5px #0000001f, 0 24px 64px #00000038",
      }}
      class="self-center my-auto border-[0.5px] border-foreground/[0.08] bg-background p-5 dark:border-foreground/[0.16] dark:bg-popover"
    >
      <View class="flex-row items-center gap-3 pb-4">
        {props.icon}
        <Text class="text-[15px] font-medium text-foreground">{props.title}</Text>
      </View>
      {props.children}
      <View class="flex-row items-center justify-end gap-2 pt-5">
        <SheetButton testID={`${props.testID}-cancel`} label="取消" onPress={props.onClose} />
        <SheetButton
          testID={`${props.testID}-confirm`}
          label={props.confirm}
          primary
          disabled={props.disabled || props.busy}
          onPress={props.onConfirm}
        />
      </View>
    </Dialog>
  );
}

function SheetButton(props: { testID: string; label: string; primary?: boolean; disabled?: boolean; onPress: () => void }) {
  const skin = () => {
    if (props.disabled) return "bg-foreground/[0.05]";
    return props.primary
      ? "bg-primary hover:bg-primary/90 active:bg-primary/75"
      : "bg-foreground/[0.09] hover:bg-foreground/[0.13] active:bg-foreground/[0.18]";
  };
  const tone = () => {
    if (props.disabled) return "text-muted-foreground";
    return props.primary ? "text-primary-foreground" : "text-foreground";
  };
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-8 items-center justify-center rounded-full px-3.5 ${skin()}`}
    >
      <Text class={`text-[13px] font-medium ${tone()}`}>{props.label}</Text>
    </Button>
  );
}

export function SheetRow(props: { label: string; hint?: string; children?: JSX.Element }) {
  return (
    <View class="min-h-[48px] flex-row items-center gap-4 border-b-[0.5px] border-hairline py-2 last:border-b-0">
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] text-foreground">{props.label}</Text>
        <If when={props.hint}>
          <Text class="text-[12px] text-muted-foreground">{props.hint}</Text>
        </If>
      </View>
      {props.children}
    </View>
  );
}

export function SheetCard(props: { children?: JSX.Element }) {
  return (
    <View class="overflow-hidden rounded-[14px] bg-card px-3.5" style={{ borderCurve: "continuous" }}>
      {props.children}
    </View>
  );
}

export const SHEET_CONTROL =
  "h-7 flex-row items-center justify-center gap-1.5 rounded-[8px] bg-foreground/[0.09] px-3 hover:bg-foreground/[0.13] active:bg-foreground/[0.18]";

export const SHEET_INPUT = "h-7 rounded-[8px] border border-field-border bg-field px-2 text-[13px] text-foreground";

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
            <Icon name="chevron-right" size={12} tone="fg" />
          </Button>
        )}
      </If>
    </View>
  );
}
