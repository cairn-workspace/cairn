import { Text } from "nsh";
import { Button } from "nsh/base";

export function EarlierButton(props: { testID: string; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class="self-center rounded-full px-3 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
    >
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
    </Button>
  );
}
