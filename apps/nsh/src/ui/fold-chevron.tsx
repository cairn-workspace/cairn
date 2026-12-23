import { reduceMotion, View } from "nsh";
import { Icon } from "./icons";

export const FOLD_TURN_MS = 180;

export function FoldChevron(props: { open: boolean; ms?: number }) {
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
      <Icon name="chevron-right" size={16} tone="muted" />
    </View>
  );
}
