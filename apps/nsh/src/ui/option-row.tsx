import type { Bounds, JSX, LayoutAnimationAnimation, ViewRef } from "nsh";
import { effect, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Icon } from "./icons";
import { NativeTooltip } from "./native-tooltip";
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

export type SegmentedControlSize = "md" | "sm";
export type SegmentedControlShape = "rounded" | "pill";

export interface SegmentedControlOption {
  id: string;
  label: string;
  icon?: string;
  testID?: string;
  accessibilityLabel?: string;
  about?: string;
  minWidth?: number;
}

const SEGMENT_SIZE = {
  md: { height: "h-8", px: "px-3", rounded: "rounded-[10px]", outerRounded: "rounded-[12px]" },
  sm: { height: "h-6", px: "px-2.5", rounded: "rounded-[8px]", outerRounded: "rounded-[10px]" },
} as const;

export function SegmentButton(props: {
  testID?: string;
  accessibilityLabel?: string;
  label: string;
  icon?: string;
  selected: boolean;
  sharedFill?: boolean;
  fullWidth?: boolean;
  size?: SegmentedControlSize;
  shape?: SegmentedControlShape;
  minWidth?: number;
  onLayout?: (bounds: Bounds) => void;
  onPressDown: () => void;
  onDragOver?: () => void;
}) {
  const size = () => SEGMENT_SIZE[props.size ?? (props.sharedFill ? "md" : "sm")];
  const radius = () => ((props.shape ?? (props.sharedFill ? "rounded" : "pill")) === "pill" ? "rounded-full" : size().rounded);
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      selected={props.selected}
      onLayout={(e) => props.onLayout?.(e.bounds)}
      onPressDown={props.onPressDown}
      onMouseMove={(e) => {
        if (e.pressedButton) props.onDragOver?.();
      }}
      style={{
        borderCurve: "continuous",
        ...(props.minWidth !== undefined ? { minWidth: props.minWidth } : {}),
      }}
      class={`${props.fullWidth ? "flex-1 min-w-0 " : ""}${size().height} ${radius()} ${size().px} flex-row gap-1.5 items-center justify-center ${props.selected ? (props.sharedFill ? "" : FILL.selected) : "hover:bg-foreground/[0.055]"}`}
    >
      <If when={props.icon}>{(name) => <Icon name={name()} size={12} tone={props.selected ? "fg" : "muted"} />}</If>
      <Text
        class={`text-[13px] ${props.selected ? "font-medium text-foreground" : "font-normal text-muted-foreground"}`}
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
  options: readonly SegmentedControlOption[];
  testIDPrefix?: string;
  size?: SegmentedControlSize;
  shape?: SegmentedControlShape;
  fullWidth?: boolean;
  framed?: boolean;
  onChange: (id: string) => void;
  onDragOver?: (id: string) => void;
}) {
  const spans = signal<Record<string, { left: number; width: number }>>({});
  const knownSpans: Record<string, { left: number; width: number }> = {};
  const chosen = () => spans()[props.value];
  const sizeKey = () => props.size ?? "md";
  const shapeKey = () => props.shape ?? "rounded";
  const size = () => SEGMENT_SIZE[sizeKey()];
  const fillRadius = () => (shapeKey() === "pill" ? "rounded-full" : size().rounded);
  const outerRadius = () => (shapeKey() === "pill" ? "rounded-full" : size().outerRounded);
  let fill: ViewRef | undefined;
  let prev = props.value;
  let animatedTo: string | undefined;
  const slide = () => {
    if (!reduceMotion()) fill?.animateLayout(SEGMENT_SLIDE);
  };
  const choose = (id: string) => {
    if (id === props.value) return;
    animatedTo = id;
    slide();
    props.onChange(id);
  };
  const drag = (id: string) => {
    if (id === props.value) return;
    animatedTo = id;
    slide();
    props.onDragOver?.(id);
  };
  effect(() => {
    const next = props.value;
    if (next === prev) return;
    prev = next;
    if (animatedTo === next) {
      animatedTo = undefined;
      return;
    }
    animatedTo = undefined;
    slide();
  });
  const track = () => (
    <View class={`relative ${size().height} flex-row items-center gap-0.5 ${props.fullWidth ? "w-full" : ""}`}>
      <If when={chosen()}>
        {(span) => (
          <View
            ref={(ref) => {
              fill = ref ?? undefined;
            }}
            testID={props.testIDPrefix ? `${props.testIDPrefix}-fill` : undefined}
            style={{ position: "absolute", top: 0, left: span().left, width: span().width, borderCurve: "continuous" }}
            class={`${size().height} ${fillRadius()} ${FILL.selected}`}
          />
        )}
      </If>
      <Each of={props.options} key={(o) => o.id}>
        {(opt) => {
          const place = (bounds: Bounds) => {
            const id = opt().id;
            const left = bounds.origin.x;
            const width = bounds.size.width;
            const current = knownSpans[id];
            if (current && current.left === left && current.width === width) return;
            knownSpans[id] = { left, width };
            queueMicrotask(() => {
              const latest = knownSpans[id];
              if (!latest || latest.left !== left || latest.width !== width) return;
              spans.update((all) => ({ ...all, [id]: { left, width } }));
            });
          };
          const segment = (onLayout?: (bounds: Bounds) => void) => (
            <SegmentButton
              testID={opt().testID ?? (props.testIDPrefix ? `${props.testIDPrefix}-${opt().id}` : undefined)}
              accessibilityLabel={opt().accessibilityLabel}
              label={opt().label}
              icon={opt().icon}
              selected={props.value === opt().id}
              sharedFill
              fullWidth={props.fullWidth}
              size={sizeKey()}
              shape={shapeKey()}
              minWidth={opt().minWidth}
              onLayout={onLayout}
              onPressDown={() => choose(opt().id)}
              onDragOver={props.onDragOver ? () => drag(opt().id) : undefined}
            />
          );
          return (
            <If when={opt().about} else={segment(place)}>
              {(about) => (
                <NativeTooltip text={about()} onLayout={place} class={props.fullWidth ? "flex-1 min-w-0" : undefined}>
                  {segment()}
                </NativeTooltip>
              )}
            </If>
          );
        }}
      </Each>
    </View>
  );
  if (props.fullWidth || props.framed) {
    return (
      <View
        class={`${props.fullWidth ? "w-full" : "self-start"} ${outerRadius()} bg-foreground/[0.045] p-[3px]`}
        style={{ borderCurve: "continuous" }}
      >
        {track()}
      </View>
    );
  }
  return track();
}
