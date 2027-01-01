import { Text, View } from "nsh";
import { formatTimeDivider, type TimestampInput } from "../lib/message-grouping";

export function TimeDivider(props: { testID?: string; at: TimestampInput; now?: number }) {
  const label = () => formatTimeDivider(props.at, props.now);
  return (
    <If when={label()}>
      {(text) => (
        <View testID={props.testID ?? "time-divider"} class="w-full items-center justify-center py-2">
          <Text class="text-[12px] text-muted-foreground tabular-nums" style={{ userSelect: "none" }}>{text()}</Text>
        </View>
      )}
    </If>
  );
}
