import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FILL } from "./surface-tokens";

const SWITCH_RULE_LEFT = "linear-gradient(to right, transparent, black)";
const SWITCH_RULE_RIGHT = "linear-gradient(to left, transparent, black)";

export function EventDivider(props: { testID: string; children?: JSX.Element }) {
  return (
    <View testID={props.testID} class="w-full flex-row items-center justify-center gap-2.5 py-0.5">
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-fill-deep" style={{ maskImage: SWITCH_RULE_LEFT }} />
      <View class="shrink flex-row flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">{props.children}</View>
      <View class="h-px min-w-6 max-w-[150px] flex-1 bg-fill-deep" style={{ maskImage: SWITCH_RULE_RIGHT }} />
    </View>
  );
}

export function DividerAction(props: { testID: string; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-6 items-center justify-center rounded-small px-2 ${FILL.press}`}
    >
      <Text class={`text-body font-medium ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}
