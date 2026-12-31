import { reduceMotion, View } from "nsh";
import { Icon, type IconSize } from "./icons";

export const FOLD_TURN_MS = 180;

export function FoldChevron(props: {
  open: boolean;
  ms?: number;
  size?: IconSize;
  icon?: "chevron-right" | "forward";
}) {
  return (
    <View
      testID="fold-chevron"
      style={{
        transform: props.open ? "rotate(90deg)" : "rotate(0deg)",
        transitionProperty: "transform",
        transitionDuration: reduceMotion() ? "0ms" : `${props.ms ?? FOLD_TURN_MS}ms`,
        transitionTimingFunction: "ease",
      }}
    >
      <Icon name={props.icon ?? "chevron-right"} size={props.size ?? 16} tone="muted" />
    </View>
  );
}
