import { Text } from "nsh";
import { Button } from "nsh/base";

export function EarlierButton(props: { testID: string; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class="self-center rounded-full px-3 py-1 hover:bg-fill active:bg-fill-press"
    >
      <Text class="text-body text-muted-foreground">{props.label}</Text>
    </Button>
  );
}
