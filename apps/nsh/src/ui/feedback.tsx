import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { Icon, type IconSize } from "./icons";
import { Spinner } from "./loading";
import { MacButton } from "./primitives";
import { FILL } from "./surface-tokens";

export function ErrorIconBadge(props: { icon: string; size?: IconSize }) {
  return (
    <View class="h-[16px] w-[16px] items-center justify-center rounded-full bg-status-error-soft border-[0.5px] border-status-error/35">
      <Icon name={props.icon} size={props.size ?? 12} tone="error" />
    </View>
  );
}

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
  touch?: boolean;
  class?: string;
}) {
  const retryId = () => props.retryTestID ?? (props.testID ? `${props.testID}-retry` : undefined);
  const dismissId = () => props.dismissTestID ?? (props.testID ? `${props.testID}-dismiss` : undefined);
  return (
    <View
      testID={props.testID}
      role="alert"
      style={{ borderCurve: "continuous" }}
      class={props.touch ? `flex-row items-center gap-2 rounded-[14px] bg-status-error/15 px-3.5 py-2.5 ${props.class ?? ""}`.trim() : `flex-row items-center gap-2 rounded-lg bg-status-error-soft ${props.compact ? "px-2.5 py-1.5" : "px-3 py-2"} ${props.class ?? ""}`.trim()}
    >
      <If when={!props.touch}>
        <Icon name="info" size={props.compact ? 12 : 16} tone="error" />
      </If>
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
          class={props.touch ? "h-11 w-11 shrink-0 items-center justify-center rounded-full" : `h-6 w-6 shrink-0 items-center justify-center rounded-md ${FILL.idle}`}
        >
          <Icon name="close" size={props.touch ? 16 : 12} tone="muted" />
        </Button>
      </If>
    </View>
  );
}

export function InlineActionFeedback(props: {
  testID?: string;
  pending: boolean;
  pendingLabel?: string;
  succeeded?: boolean;
  successMessage?: string | null;
  error: string | null;
  onRetry?: () => void;
  retryLabel?: string;
  onDismiss?: () => void;
  compact?: boolean;
  class?: string;
}) {
  return (
    <>
      <If when={props.pending}>
        <View
          testID={props.testID ? `${props.testID}-pending` : undefined}
          role="status"
          class={`h-[18px] flex-row items-center gap-1.5 ${props.class ?? ""}`.trim()}
        >
          <Spinner size={11} />
          <If when={Boolean(props.pendingLabel)}>
            <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {props.pendingLabel}
            </Text>
          </If>
        </View>
      </If>
      <If when={!props.pending && Boolean(props.error)}>
        <InlineError
          testID={props.testID ? `${props.testID}-error` : undefined}
          message={props.error ?? ""}
          onRetry={props.onRetry}
          retryLabel={props.retryLabel}
          onDismiss={props.onDismiss}
          compact={props.compact}
          class={props.class}
        />
      </If>
      <If when={!props.pending && !props.error && Boolean(props.succeeded) && Boolean(props.successMessage)}>
        <View
          testID={props.testID ? `${props.testID}-success` : undefined}
          role="status"
          class={`h-[18px] flex-row items-center gap-1.5 ${props.class ?? ""}`.trim()}
        >
          <Icon name="check" size={12} tone="accent" />
          <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.successMessage}
          </Text>
        </View>
      </If>
    </>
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
