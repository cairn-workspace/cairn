import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FILL } from "../ui/surface-tokens";
import { traceText } from "./WorkTrace";

export function SendQueuedNow(props: { onSend: () => Promise<unknown> }) {
  const busy = signal(false);
  return (
    <View class="-mb-2 flex-row pr-2">
      <Button
        testID="queued-send-now"
        disabled={busy()}
        onPress={() => {
          busy.set(true);
          void props.onSend().finally(() => busy.set(false));
        }}
        class={`group/send h-6 justify-center rounded-full px-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Text class="text-[14px] text-foreground/35 group-hover/send:text-foreground">{traceText().sendNow}</Text>
      </Button>
    </View>
  );
}
