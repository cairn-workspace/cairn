import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";

export function WaitingMessage(props: { onWithdraw: () => Promise<unknown> }) {
  const busy = signal(false);
  return (
    <View testID="waiting-message" class="flex-row items-center gap-1">
      <Text class="text-[12px] text-muted-foreground">还没读到</Text>
      <Button
        testID="withdraw-message"
        disabled={busy()}
        onPress={() => {
          busy.set(true);
          void props.onWithdraw().finally(() => busy.set(false));
        }}
        class="rounded-[6px] px-1.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        <Text class="text-[12px] font-medium text-foreground">撤回</Text>
      </Button>
    </View>
  );
}
