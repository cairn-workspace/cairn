import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FILL } from "../ui/surface-tokens";
import { traceText } from "./WorkTrace";

function QueuedAction(props: { testID: string; label: string; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.busy}
      onPress={props.onPress}
      class={`group/act h-6 justify-center rounded-full px-2.5 ${FILL.press}`}
    >
      <Text class="text-read text-foreground/35 group-hover/act:text-foreground">{props.label}</Text>
    </Button>
  );
}

export function QueuedActions(props: { queued: { sendNow: () => Promise<unknown>; withdraw: () => Promise<unknown> } }) {
  const busy = signal(false);
  const run = (act: () => Promise<unknown>) => {
    busy.set(true);
    void act().finally(() => busy.set(false));
  };
  return (
    <View class="-mb-2 flex-row pr-2">
      <QueuedAction testID="queued-withdraw" label={traceText().withdraw} busy={busy()} onPress={() => run(props.queued.withdraw)} />
      <QueuedAction testID="queued-send-now" label={traceText().sendNow} busy={busy()} onPress={() => run(props.queued.sendNow)} />
    </View>
  );
}
