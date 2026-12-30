import { cleanup, signal, Text, untracked, View } from "nsh";
import { t } from "../../i18n";
import {
  type TakeoverCardContent,
  takeoverComputer,
  takeoverMinutesLeft,
  takeoverReceipt,
  takeoverTargetTitle,
} from "../../lib/takeover-card";
import {
  computers,
  computerScreenSessions,
  launchComputerScreen,
  loadComputers,
} from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { InlineActionCard } from "../../ui/action-card";
import { CARD_ROW } from "../../ui/notice-card";
import { MacButton } from "../../ui/primitives";
import { SheetButton } from "../../ui/settings-parts";

const TICK_MS = 15_000;
const COMPUTERS_REFRESH_MS = 3_000;

function TakeoverBadge(props: { outcome: TakeoverCardContent["outcome"] }) {
  return (
    <View class="relative shrink-0">
      <View
        style={{ borderCurve: "continuous" }}
        class="h-7 w-7 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background"
      >
        <Icon name="monitor" size={16} tone="fg" />
      </View>
      <If when={props.outcome === "handed-back"}>
        <View
          style={{ position: "absolute", right: -5, bottom: -5 }}
          class="h-3.5 w-3.5 items-center justify-center rounded-full bg-status-running"
        >
          <Icon name="check" size={12} tone="primary-fg" />
        </View>
      </If>
    </View>
  );
}

export function TakeoverCard(props: { card: TakeoverCardContent }) {
  const now = signal(Date.now());
  const action = useFallibleAction({ resetOn: () => props.card.id });

  const openAndTakeOver = () =>
    action.run(
      async () => {
        if (computers().length === 0) await loadComputers();
        const target = takeoverComputer(computers());
        if (!target || target.machine?.online !== true || target.state === "failed") {
          return {
            ok: false,
            error: target === null ? t("takeoverCard.noComputer") : t("takeoverCard.offline"),
          };
        }
        launchComputerScreen(target.id, takeoverTargetTitle(target), true);
        return { ok: true };
      },
      { fallbackError: t("takeoverCard.offline") },
    );

  if (untracked(() => props.card.outcome) === "waiting") {
    void loadComputers();
    const clockTimer = setInterval(() => now.set(Date.now()), TICK_MS);
    const pollTimer = setInterval(() => void loadComputers(), COMPUTERS_REFRESH_MS);
    cleanup(() => {
      clearInterval(clockTimer);
      clearInterval(pollTimer);
    });
  }

  const computer = () => takeoverComputer(computers());
  const browser = () => computer()?.kind === "browser";
  const online = () => computer()?.machine?.online === true && computer()?.state !== "failed";
  const held = () => {
    const target = computer();
    if (!target) return false;
    return target.controlHolder === "user" || Boolean(computerScreenSessions()[target.id]?.leaseId);
  };
  const left = () => takeoverMinutesLeft(props.card.startedAt, now());
  const title = () =>
    held() ? (browser() ? t("takeoverCard.holdingBrowser") : t("takeoverCard.holdingComputer")) : t("takeoverCard.needsLogin");
  const detail = () =>
    held()
      ? browser()
        ? t("takeoverCard.holdingBrowserDetail")
        : t("takeoverCard.holdingComputerDetail")
      : props.card.reason || t("takeoverCard.defaultReason");
  const statusText = () => {
    if (!online()) return computer() === null ? t("takeoverCard.noComputer") : t("takeoverCard.offline");
    const mins = left();
    return mins !== null ? t("takeoverCard.minutesLeft", { mins }) : "";
  };
  const receipt = () => takeoverReceipt(props.card);

  return (
    <If
      when={props.card.outcome === "waiting"}
      else={
        <InlineActionCard testID={`takeover-receipt-${props.card.id}`} row>
          <TakeoverBadge outcome={props.card.outcome} />
          <View class="min-w-0 shrink">
            <Text class={CARD_ROW.title}>{receipt().title}</Text>
            <Text class={CARD_ROW.detail} style={{ numberOfLines: 1 }}>
              {receipt().detail}
            </Text>
          </View>
          <If when={receipt().retryable}>
            <MacButton
              testID="takeover-retry"
              label={t("takeoverCard.retry")}
              busy={action.pending()}
              onPress={() => void openAndTakeOver()}
            />
          </If>
        </InlineActionCard>
      }
    >
      <InlineActionCard testID={`takeover-card-${props.card.id}`} wide>
        <View class="gap-3 p-2.5">
          <View class="flex-row items-start gap-3">
            <TakeoverBadge outcome="waiting" />
            <View class="min-w-0 flex-1">
              <Text class={CARD_ROW.title}>{title()}</Text>
              <Text class={CARD_ROW.detail}>{detail()}</Text>
            </View>
          </View>
          <View class="flex-row items-center gap-2">
            <Text
              testID="takeover-status"
              class="min-w-0 flex-1 text-[12px] leading-[17px] text-muted-foreground"
            >
              {statusText()}
            </Text>
            <SheetButton
              testID="takeover-open"
              label={held() ? t("takeoverCard.viewScreen") : t("takeoverCard.takeOver")}
              primary={!held()}
              busy={action.pending()}
              disabled={!online()}
              onPress={() => void openAndTakeOver()}
            />
          </View>
          <If when={action.error()}>
            {(message) => (
              <InlineError
                testID="takeover-error"
                message={message()}
                onRetry={() => void openAndTakeOver()}
                onDismiss={action.clearError}
              />
            )}
          </If>
        </View>
      </InlineActionCard>
    </If>
  );
}
