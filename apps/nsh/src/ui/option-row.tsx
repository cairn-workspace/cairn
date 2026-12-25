import type { Bounds, JSX, ViewStyle, LayoutAnimationAnimation, ViewRef } from "nsh";
import { Text, View, reduceMotion, signal } from "nsh";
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
  shape?: string;
  corners?: ViewStyle;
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
      style={{ borderCurve: "continuous", ...props.corners }}
      class={`${props.shape ?? OPTION_ROW.shape} ${props.selected ? FILL.selected : FILL.idle}`}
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
      class={`${props.fullWidth ? "flex-1 min-w-0 " : ""}${props.sharedFill ? "h-8 rounded-row px-3" : "h-6 rounded-full px-2.5"} flex-row gap-1.5 items-center justify-center ${props.selected ? (props.sharedFill ? "" : FILL.selected) : FILL.idle}`}
    >
      <If when={props.icon}>{(name) => <Icon name={name()} size={12} tone={props.selected ? "fg" : "muted"} />}</If>
      <Text
        class={`text-body ${props.selected ? "font-medium text-foreground" : "font-normal text-muted-foreground"}`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

const SEGMENT_SLIDE: LayoutAnimationAnimation = { type: "bezier", duration: 300, bezier: [0.16, 1, 0.3, 1] };

export function SegmentedControl(props: {
  value: string;
  options: readonly { id: string; label: string; icon?: string }[];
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
            class={`h-8 rounded-row ${FILL.selected}`}
          />
        )}
      </If>
      <Each of={props.options} key={(o) => o.id}>
        {(opt) => (
          <SegmentButton
            testID={props.testIDPrefix ? `${props.testIDPrefix}-${opt().id}` : undefined}
            label={opt().label}
            icon={opt().icon}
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
        class="w-full rounded-card bg-fill p-[3px]"
        style={{ borderCurve: "continuous" }}
      >
        {track()}
      </View>
    );
  }
  return track();
}
