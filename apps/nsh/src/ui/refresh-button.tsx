import { Button } from "nsh/base";
import { Icon } from "./icons";
import { Spinner } from "./loading";
import { FILL } from "./surface-tokens";

export function RefreshButton(props: {
  testID?: string;
  accessibilityLabel: string;
  loading?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled || props.loading}
      onPress={props.onPress}
      class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} ${
        props.disabled ? "opacity-45" : ""
      }`}
    >
      <If when={props.loading}>
        <Spinner size={14} />
      </If>
      <If when={!props.loading}>
        <Icon name="refresh" size={14} tone="fg" />
      </If>
    </Button>
  );
}
