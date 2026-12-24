import type { Bounds, JSX } from "nsh";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { Icon } from "./icons";
import { FILL, OPTION_ROW } from "./surface-tokens";

export function OptionContent(props: { icon?: JSX.Element; label: string; detail?: string; trailing?: JSX.Element }) {
  return (
    <View class="flex-1 min-w-0 flex-row items-center gap-2">
      <If when={props.icon}>
        <View class="w-4 items-center shrink-0">{props.icon}</View>
      </If>
      <Text class={`${props.detail ? "max-w-[60%] shrink-0" : "flex-1"} ${OPTION_ROW.label}`} style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
      <If when={props.detail}>
        <Text class={`min-w-0 flex-1 ${OPTION_ROW.detail}`} style={{ numberOfLines: 1 }}>
          {props.detail}
        </Text>
      </If>
      <If when={props.trailing}>{props.trailing}</If>
    </View>
  );
}

export function OptionRow(props: {
  testID?: string;
  icon?: JSX.Element;
  label: string;
  detail?: string;
  trailing?: JSX.Element;
  selected: boolean;
  onPress?: () => void;
  onPressDown?: () => void;
  onMouseMove?: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      selected={props.selected}
      onPress={props.onPress}
      onPressDown={props.onPressDown}
      onMouseMove={() => props.onMouseMove?.()}
      style={{ borderCurve: "continuous" }}
      class={`${OPTION_ROW.shape} ${props.selected ? FILL.selected : FILL.idle}`}
    >
      <OptionContent icon={props.icon} label={props.label} detail={props.detail} trailing={props.trailing} />
    </Button>
  );
}

export function OptionDetail(props: { text: string }) {
  return (
    <Text class={`${OPTION_ROW.detail} shrink-0`} style={{ numberOfLines: 1 }}>
      {props.text}
    </Text>
  );
}

export function OptionDivider() {
  return <View class={OPTION_ROW.divider} />;
}

export function OptionHeading(props: { label: string }) {
  return (
    <View class="h-7 justify-end px-2 pb-1.5">
      <Text class={OPTION_ROW.heading}>{props.label}</Text>
    </View>
  );
}

export function SegmentButton(props: {
  testID?: string;
  label: string;
  icon?: string;
  badge?: string;
  selected: boolean;
  sharedFill?: boolean;
  fullWidth?: boolean;
  onLayout?: (bounds: Bounds) => void;
  onPressDown: () => void;
  onDragOver?: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      selected={props.selected}
      onLayout={(e) => props.onLayout?.(e.bounds)}
      onPressDown={props.onPressDown}
      onMouseMove={(e) => {
        if (e.pressedButton) props.onDragOver?.();
      }}
      style={{ borderCurve: "continuous" }}
      class={`${props.fullWidth ? "flex-1 min-w-0 " : ""}${props.sharedFill ? "h-8 rounded-[10px] px-3" : "h-6 rounded-full px-2.5"} flex-row gap-1.5 items-center justify-center ${props.selected ? (props.sharedFill ? "" : FILL.selected) : FILL.idle}`}
    >
      <If when={props.icon}>{(name) => <Icon name={name()} size={12} tone={props.selected ? "fg" : "muted"} />}</If>
      <Text
        class={`text-[13px] ${props.selected ? "font-medium text-foreground" : "font-normal text-muted-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
      <If when={props.badge}>
        {(badge) => (
          <View class="rounded-full bg-status-running-soft px-1.5 py-[0.5px]">
            <Text class="text-[10.5px] font-medium text-status-running" style={{ numberOfLines: 1 }}>
              {badge()}
            </Text>
          </View>
        )}
      </If>
    </Button>
  );
}
