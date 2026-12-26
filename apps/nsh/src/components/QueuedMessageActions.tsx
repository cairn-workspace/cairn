import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { FILL } from "../ui/surface-tokens";

export function SendQueuedNow(props: {
  queuedId?: string;
  testID?: string;
  label?: string;
  disabled?: boolean;
  onSend: () => Promise<unknown> | void;
}) {
  const busy = signal(false);
  const text = () => props.label ?? t("attachments.sendNow");
  const disabled = () => Boolean(props.disabled) || busy();
  return (
    <View class="-mb-2 flex-row pr-2">
      <Button
        testID={props.testID ?? (props.queuedId ? `queued-send-now-${props.queuedId}` : "queued-send-now")}
        accessibilityLabel={text()}
        disabled={disabled()}
        onPress={() => {
          if (disabled()) return;
          busy.set(true);
          void Promise.resolve(props.onSend()).finally(() => busy.set(false));
        }}
        class={`group/send h-6 justify-center rounded-full px-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Text class="text-[14px] text-foreground/35 group-hover/send:text-foreground">{text()}</Text>
      </Button>
    </View>
  );
}
