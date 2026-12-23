import { signal, Text, View } from "nsh";
import { SLIDER_THUMB } from "./surface-tokens";

const THUMB = 22;
const EDGE = 3;

export function ValueSlider(props: {
  testID?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  said?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const width = signal(0);
  let grabbedAt = 0;
  const room = () => Math.max(1, width() - THUMB - EDGE * 2);
  const share = () => (props.max > props.min ? Math.max(0, Math.min(1, (props.value - props.min) / (props.max - props.min))) : 0);
  const pick = (value: number) => {
    if (props.disabled) return;
    const step = props.step > 0 ? props.step : 0;
    const snapped = step ? props.min + Math.round((value - props.min) / step) * step : value;
    const next = Number(Math.max(props.min, Math.min(props.max, snapped)).toFixed(6));
    if (next !== props.value) props.onChange(next);
  };
  const pickAt = (x: number) => pick(props.min + ((x - THUMB / 2 - EDGE) / room()) * (props.max - props.min));
  const nudge = (by: number) => pick(props.value + by * (props.step || (props.max - props.min) / 100));
  return (
    <View
      testID={props.testID}
      role="adjustable"
      accessibilityLabel={props.label}
      accessibilityValue={{ min: props.min, max: props.max, now: props.value, text: props.said }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => nudge(e.actionName === "increment" ? 1 : -1)}
      onPress={() => {}}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowUp") nudge(1);
        else if (e.key === "ArrowLeft" || e.key === "ArrowDown") nudge(-1);
        else if (e.key === "Home") pick(props.min);
        else if (e.key === "End") pick(props.max);
      }}
      onLayout={(e) => width.set(e.bounds.size.width)}
      onStartShouldSetResponder={() => !props.disabled}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        const thumbAt = EDGE + share() * room();
        grabbedAt = e.pageX - e.locationX;
        if (e.locationX < thumbAt || e.locationX > thumbAt + THUMB) pickAt(e.locationX);
        else grabbedAt += e.locationX - thumbAt - THUMB / 2;
        return true;
      }}
      onResponderMove={(e) => pickAt(e.pageX - grabbedAt)}
      class={`relative h-7 w-full rounded-full bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-foreground/40 ${props.disabled ? "opacity-40" : ""}`}
    >
      <View
        class="absolute left-0 top-0 bottom-0 rounded-full bg-foreground/[0.16]"
        style={{ width: Math.max(THUMB + EDGE * 2, EDGE * 2 + THUMB + share() * room()), pointerEvents: "none" }}
      />
      <Text testID="slider-surface" accessible={false} class="absolute inset-0" style={{ userSelect: "none" }}>{" "}</Text>
      <View class="absolute h-[22px] w-[22px]" style={{ ...SLIDER_THUMB, top: EDGE, left: EDGE + share() * room(), pointerEvents: "none" }} />
    </View>
  );
}
