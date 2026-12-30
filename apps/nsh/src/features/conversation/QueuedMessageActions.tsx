import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";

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
    <View class="flex-row justify-end pr-1.5 pt-0.5">
      <Button
        testID={props.testID ?? (props.queuedId ? `queued-send-now-${props.queuedId}` : "queued-send-now")}
        accessibilityLabel={text()}
        disabled={disabled()}
        onPress={() => {
          if (disabled()) return;
          busy.set(true);
          void Promise.resolve(props.onSend()).finally(() => busy.set(false));
        }}
        class="group/send py-0.5"
      >
        <Text class="text-[13px] font-normal text-foreground/45 group-hover/send:text-foreground/80 group-active/send:text-foreground">{text()}</Text>
      </Button>
    </View>
  );
}
