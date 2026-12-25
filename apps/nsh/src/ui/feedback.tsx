import { Text, View } from "nsh";
import { t } from "../i18n";
import { Icon } from "./icons";
import { MacButton } from "./primitives";

export function InlineError(props: {
  testID?: string;
  message: string;
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  class?: string;
}) {
  const retryId = () => props.retryTestID ?? (props.testID ? `${props.testID}-retry` : undefined);
  return (
    <View
      testID={props.testID}
      style={{ borderCurve: "continuous" }}
      class={`flex-row items-center gap-2 rounded-lg bg-status-error-soft px-3 py-2 ${props.class ?? ""}`.trim()}
    >
      <Icon name="info" size={16} tone="error" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[12.5px] leading-[18px] text-status-error">{props.message}</Text>
        <If when={Boolean(props.detail)}>
          <Text class="text-[12px] leading-[16px] text-status-error/85">{props.detail}</Text>
        </If>
      </View>
      <If when={Boolean(props.onRetry)}>
        <MacButton
          testID={retryId()}
          label={props.retryLabel ?? t("ui.feedback.retry")}
          onPress={() => props.onRetry?.()}
        />
      </If>
    </View>
  );
}

export function EmptyLine(props: {
  testID?: string;
  text: string;
  align?: "left" | "center";
  class?: string;
}) {
  return (
    <Text
      testID={props.testID}
      class={`py-1.5 text-[12px] text-muted-foreground ${props.align === "center" ? "text-center" : ""} ${props.class ?? ""}`.trim()}
    >
      {props.text}
    </Text>
  );
}
