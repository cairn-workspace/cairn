import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FILL } from "../ui/surface-tokens";

export interface QueuedActions {
  sendNow: () => Promise<unknown>;
  withdraw: () => Promise<unknown>;
}

export function QueuedMessageActions(props: { actions: QueuedActions }) {
  const busy = signal(false);
  const run = (action: () => Promise<unknown>) => {
    busy.set(true);
    void action().finally(() => busy.set(false));
  };
  const action = (testID: string, label: string, act: () => Promise<unknown>) => (
    <Button
      testID={testID}
      disabled={busy()}
      onPress={() => run(act)}
      class={`h-6 justify-center rounded-[6px] px-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <Text class="text-[12px] text-muted-foreground">{label}</Text>
    </Button>
  );
  return (
    <View class="-mb-2 -mt-0.5 flex-row items-center gap-0.5 pr-1">
      {action("queued-withdraw", "撤回", props.actions.withdraw)}
      {action("queued-send-now", "现在发送", props.actions.sendNow)}
    </View>
  );
}
