import type { JSX, ViewRef } from "nsh";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { KeyCaps } from "./key-cap";
import { CARD_ROW } from "./notice-card";
import { FILL } from "./surface-tokens";

export function InlineActionCard(props: {
  testID?: string;
  wide?: boolean;
  row?: boolean;
  class?: string;
  cardRef?: (ref: ViewRef | null) => void;
  children: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      ref={props.cardRef}
      style={{ borderCurve: "continuous" }}
      class={`relative z-10 mt-1 max-w-full self-start overflow-hidden rounded-[16px] bg-background ${props.wide ? "w-[520px]" : ""} ${props.row ? "flex-row items-center gap-3 px-2.5 py-2" : ""} ${props.class ?? ""}`}
    >
      <View class={`absolute inset-0 ${CARD_ROW.fill}`} />
      {props.children}
    </View>
  );
}

export function CardActionPill(props: {
  testID?: string;
  label: string;
  keys?: readonly string[];
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-[30px] flex-row items-center justify-center gap-2 rounded-full ${props.keys && props.keys.length > 0 ? "pl-3 pr-[5px]" : "px-3"} ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Text class="text-[13px] text-foreground">{props.label}</Text>
      <If when={props.keys && props.keys.length > 0}>
        <KeyCaps keys={props.keys ?? []} />
      </If>
    </Button>
  );
}
