import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { Icon, type IconSize } from "./icons";
import { Spinner } from "./loading";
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

export const COMPACT_FEEDBACK_SLOT_HEIGHT = 40;
export const DEFAULT_FEEDBACK_SLOT_HEIGHT = 44;

export function InlineErrorSlot(props: {
  slotTestID?: string;
  testID?: string;
  message: string | null | undefined;
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retryTestID?: string;
  onDismiss?: () => void;
  dismissTestID?: string;
  compact?: boolean;
  slotHeight?: number;
  class?: string;
  errorClass?: string;
}) {
  const height = () =>
    props.slotHeight ?? (props.compact ? COMPACT_FEEDBACK_SLOT_HEIGHT : DEFAULT_FEEDBACK_SLOT_HEIGHT);
  return (
    <View
      testID={props.slotTestID}
      class={`w-full overflow-hidden justify-center ${props.class ?? ""}`.trim()}
      style={{ height: height() }}
    >
      <If when={Boolean(props.message)}>
        <InlineError
          testID={props.testID}
          message={props.message ?? ""}
          detail={props.detail}
          onRetry={props.onRetry}
          retryLabel={props.retryLabel}
          retryTestID={props.retryTestID}
          onDismiss={props.onDismiss}
          dismissTestID={props.dismissTestID}
          compact={props.compact}
          class={props.errorClass}
        />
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
  slotHeight?: number;
  class?: string;
}) {
  const height = () =>
    props.slotHeight ?? (props.compact ? COMPACT_FEEDBACK_SLOT_HEIGHT : DEFAULT_FEEDBACK_SLOT_HEIGHT);
  return (
    <View
      testID={props.testID ? `${props.testID}-slot` : undefined}
      class={`w-full overflow-hidden justify-center ${props.class ?? ""}`.trim()}
      style={{ height: height() }}
    >
      <If when={props.pending}>
        <View
          testID={props.testID ? `${props.testID}-pending` : undefined}
          role="status"
          class="h-[18px] flex-row items-center gap-1.5"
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
        />
      </If>
      <If when={!props.pending && !props.error && Boolean(props.succeeded) && Boolean(props.successMessage)}>
        <View
          testID={props.testID ? `${props.testID}-success` : undefined}
          role="status"
          class="h-[18px] flex-row items-center gap-1.5"
        >
          <Icon name="check" size={12} tone="accent" />
          <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.successMessage}
          </Text>
        </View>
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

export function StatusIconBadge(props: {
  icon: Parameters<typeof Icon>[0]["name"];
  tone?: "error";
  size?: number;
  iconSize?: IconSize;
  class?: string;
}) {
  const size = props.size ?? 16;
  return (
    <View
      style={{ width: size, height: size }}
      class={`items-center justify-center rounded-full bg-status-error-soft border-[0.5px] border-status-error/35 ${props.class ?? ""}`.trim()}
    >
      <Icon name={props.icon} size={props.iconSize ?? 12} tone={props.tone ?? "error"} />
    </View>
  );
}
