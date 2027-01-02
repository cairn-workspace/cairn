import { type JSX, View } from "nsh";
import { Button } from "nsh/base";
import { FoldChevron } from "./fold-chevron";
import { TYPE } from "./typography-tokens";

export const TRACE_ROW_LABEL = `${TYPE.trace} text-muted-foreground transition-colors duration-150 group-hover:text-foreground`;

const CHEVRON_CLOSED_CLASS =
  "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100";

const TRIGGER_VARIANT_CLASS = {
  turn: "self-start -mx-2 gap-1 px-2 py-2",
  row: "self-start -mx-2 gap-2 px-2 py-2",
  inline: "-ml-2 min-w-0 shrink gap-2 pl-2",
  summary: "self-start gap-2 px-2 py-1.5",
} as const;

const CHEVRON_OFFSET_CLASS = {
  turn: "",
  row: "-ml-1",
  inline: "-ml-1",
  summary: "-ml-0.5",
} as const;

export function TraceDisclosureTrigger(props: {
  testID: string;
  chevronTestID?: string;
  variant: keyof typeof TRIGGER_VARIANT_CLASS;
  open: boolean;
  fixed?: boolean;
  onPress: () => void;
  children: JSX.Element;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityState={{ expanded: props.open }}
      disabled={props.fixed}
      onPress={props.onPress}
      style={{ userSelect: "none" }}
      class={`group max-w-full flex-row items-center ${TRIGGER_VARIANT_CLASS[props.variant]}`}
    >
      {props.children}
      <If when={!props.fixed}>
        <View
          testID={props.chevronTestID ?? `${props.testID}-chevron`}
          class={`${CHEVRON_OFFSET_CLASS[props.variant]} transition-opacity duration-150 ${
            props.open ? "opacity-100" : CHEVRON_CLOSED_CLASS
          }`}
        >
          <FoldChevron open={props.open} ms={150} />
        </View>
      </If>
    </Button>
  );
}
