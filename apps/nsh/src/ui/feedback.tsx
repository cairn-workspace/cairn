import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { Icon } from "./icons";
import { MacButton } from "./primitives";
import { FILL } from "./surface-tokens";

export function InlineError(props: {
  testID?: string;
  message: string;
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  onDismiss?: () => void;
  dismissTestID?: string;
  compact?: boolean;
  class?: string;
}) {
  const retryId = () => props.retryTestID ?? (props.testID ? `${props.testID}-retry` : undefined);
  const dismissId = () => props.dismissTestID ?? (props.testID ? `${props.testID}-dismiss` : undefined);
  return (
    <View
      testID={props.testID}
      role="alert"
      style={{ borderCurve: "continuous" }}
      class={`flex-row items-center gap-2 rounded-lg bg-status-error-soft ${props.compact ? "px-2.5 py-1.5" : "px-3 py-2"} ${props.class ?? ""}`.trim()}
    >
      <Icon name="info" size={props.compact ? 12 : 16} tone="error" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text
          class={`${props.compact ? "text-[12px] leading-[16px]" : "text-[13px] leading-[18px]"} text-status-error`}
          style={props.compact ? { numberOfLines: 1 } : undefined}
        >
          {props.message}
        </Text>
        <If when={Boolean(props.detail)}>
          <Text
            class="text-[12px] leading-[16px] text-status-error/85"
            style={props.compact ? { numberOfLines: 1 } : undefined}
          >
            {props.detail}
          </Text>
        </If>
      </View>
      <If when={Boolean(props.onRetry)}>
        <MacButton
          testID={retryId()}
          label={props.retryLabel ?? t("ui.feedback.retry")}
          onPress={() => props.onRetry?.()}
        />
      </If>
      <If when={Boolean(props.onDismiss)}>
        <Button
          testID={dismissId()}
          accessibilityLabel={t("phoneSessions.dismissError")}
          onPress={() => props.onDismiss?.()}
          class={`h-6 w-6 shrink-0 items-center justify-center rounded-md ${FILL.idle}`}
        >
          <Icon name="close" size={12} tone="muted" />
        </Button>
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
