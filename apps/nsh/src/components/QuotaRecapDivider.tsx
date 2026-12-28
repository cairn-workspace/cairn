import {
  createAnimatedValue,
  Easing,
  effect,
  type JSX,
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import { Button, Collapsible } from "nsh/base";
import { formatAccountSwitchSummaryMarkdown } from "../../../../packages/shared/src/records/account-policy";
import type {
  AccountSwitchedContent,
  QuotaExhaustedContent,
  QuotaRecapAccount,
  QuotaRecapConsumer,
  QuotaUsageRecap,
} from "../../../../packages/shared/src/records/runner-accounts";
import {
  accountSwitchedHeadline,
  formatCompactTokens,
  formatResetMoment,
  providerName,
  quotaExhaustedHeadline,
} from "../lib/format";
import { quotaPeriod } from "../lib/accounts";
import { getLocale, t } from "../i18n";
import { bootstrapData, openSettings } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { EventDivider } from "../ui/event-divider";
import { FoldChevron } from "../ui/fold-chevron";
import { BrandMark, Icon } from "../ui/icons";
import { StatusDot } from "../ui/primitives";
import { FILL, HOVER_FADE } from "../ui/surface-tokens";
import { openTask } from "../ui/task-menu";
import { CompactionSummaryDivider, SummaryMarkdownCard, SummaryToggleButton } from "./SummaryMarkdownDivider";

const BAR_FILLS = ["bg-heat-4", "bg-heat-3", "bg-heat-2"] as const;

function leftPercentOf(used?: number): number | null {
  if (used === undefined || !Number.isFinite(used)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

function buildCopySummary(headline: string, recap: QuotaUsageRecap): string {
  const lines = [headline];
  if (recap.totalTokens > 0) {
    lines.push(
      t("quotaRecap.windowUsed", {
        hours: recap.windowHours,
        tokens: formatCompactTokens(recap.totalTokens),
        count: recap.consumerCount,
      }),
    );
    for (const item of recap.topConsumers) {
      lines.push(
        `- ${item.title}：${formatCompactTokens(item.totalTokens)}（${item.sharePercent}%）`,
      );
    }
  }
  return lines.join("\n");
}

function taskOf(item: QuotaRecapConsumer) {
  return item.kind === "task" ? bootstrapData()?.todos?.find((t) => t.id === item.id) : undefined;
}

function periodOf(account?: QuotaRecapAccount) {
  return account?.windowName
    ? quotaPeriod({ name: account.windowName, durationMs: account.windowDurationMs })
    : t("quotaRecap.quotaLabel");
}

function sameMoment(a?: string, b?: string) {
  return a !== undefined && b !== undefined && Date.parse(a) === Date.parse(b);
}

function ProportionalBar(props: { percent: number; fillClass: string }) {
  const filled = () => Math.max(2, Math.min(100, Math.round(props.percent)));
  const rest = () => Math.max(0, 100 - filled());
  return (
    <View class="h-[5px] w-full flex-row overflow-hidden rounded-full bg-foreground/[0.07]">
      <View
        class={`h-[5px] rounded-full ${props.fillClass}`}
        style={{ flexGrow: filled(), flexBasis: 0 }}
      />
      <If when={rest() > 0}>
        <View style={{ flexGrow: rest(), flexBasis: 0 }} />
      </If>
    </View>
  );
}

function ConsumerRow(props: { item: QuotaRecapConsumer; index: number }) {
  const fill = () => BAR_FILLS[Math.min(props.index, BAR_FILLS.length - 1)]!;
  return (
    <Button
      testID={`recap-consumer-${props.item.id}`}
      onPress={() => {
        const task = taskOf(props.item);
        if (task) openTask(task);
      }}
      style={{ cursor: "default" }}
      class={`w-full rounded-[8px] px-2 py-1.5 ${HOVER_FADE} hover:bg-foreground/[0.085] active:bg-foreground/[0.14]`}
    >
      <View class="w-full gap-1.5">
        <View class="flex-row items-center justify-between gap-2.5">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Text
              class="shrink text-[13px] font-medium text-foreground"
              style={{ numberOfLines: 1, cursor: "default" }}
            >
              {props.item.title}
            </Text>
            <If when={props.item.model}>
              {(model) => (
                <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1, cursor: "default" }}>
                  {model()}
                </Text>
              )}
            </If>
          </View>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <Text
              class="font-mono text-[12px] text-muted-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {formatCompactTokens(props.item.totalTokens)}
            </Text>
            <Text
              class="w-[34px] text-right font-mono text-[12px] font-semibold text-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {props.item.sharePercent}%
            </Text>
            <Icon name="chevron-right" size={12} tone="muted" />
          </View>
        </View>
        <ProportionalBar percent={props.item.sharePercent} fillClass={fill()} />
      </View>
    </Button>
  );
}

function PlainConsumerRow(props: { item: QuotaRecapConsumer; index: number }) {
  const fill = () => BAR_FILLS[Math.min(props.index, BAR_FILLS.length - 1)]!;
  return (
    <View testID={`recap-consumer-${props.item.id}`} class="w-full gap-1.5 px-2 py-1.5">
      <View class="flex-row items-center justify-between gap-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text
            class="shrink text-[13px] font-medium text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {props.item.title}
          </Text>
          <If when={props.item.model}>
            {(model) => (
              <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {model()}
              </Text>
            )}
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <Text
            class="font-mono text-[12px] text-muted-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {formatCompactTokens(props.item.totalTokens)}
          </Text>
          <Text
            class="w-[34px] text-right font-mono text-[12px] font-semibold text-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {props.item.sharePercent}%
          </Text>
          <View class="w-[12px]" />
        </View>
      </View>
      <ProportionalBar percent={props.item.sharePercent} fillClass={fill()} />
    </View>
  );
}

function ExhaustedAccountStrip(props: {
  accounts: readonly QuotaRecapAccount[];
  earliestResetAt?: string;
}) {
  return (
    <View class="flex-row flex-wrap gap-2">
      <Each of={props.accounts} key={(a) => a.accountId}>
        {(acct) => {
          const isEarliest = () =>
            props.accounts.length > 1 && sameMoment(acct().resetsAt, props.earliestResetAt);
          const left = () => leftPercentOf(acct().usedPercent);
          const resetLabel = () => formatResetMoment(acct().resetsAt);
          return (
            <View
              style={{ borderCurve: "continuous" }}
              class="min-w-[190px] flex-1 gap-1.5 rounded-[9px] border-[0.5px] border-foreground/[0.065] bg-background px-3 py-2"
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text
                  class="shrink text-[12px] font-medium text-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {acct().label}
                </Text>
                <If when={resetLabel().length > 0}>
                  <Text
                    class={`text-[11px] font-medium ${isEarliest() ? "text-status-waiting" : "text-muted-foreground"}`}
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {resetLabel()}
                    {isEarliest() ? t("quotaRecap.earliest") : t("quotaRecap.reset")}
                  </Text>
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <Text class="text-[11px] text-muted-foreground">
                  {periodOf(acct())}
                </Text>
                <View class="h-[5px] flex-1 overflow-hidden rounded-full bg-foreground/[0.09]">
                  <View class="h-[5px] rounded-full bg-status-waiting" style={{ width: `${left() ?? 0}%` }} />
                </View>
                <Text class="text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                  {left() === null ? t("quotaRecap.unknown") : <>{t("quotaRecap.leftPrefix")}<Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{left()}%</Text>{t("quotaRecap.leftSuffix")}</>}
                </Text>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function UsageRecapCard(props: {
  id: string;
  vendor: string;
  machineName?: string;
  headline: string;
  recap: QuotaUsageRecap;
  mode: "switched" | "exhausted";
  moved?: number;
  earliestResetAt?: string;
  accountLabel?: string;
}) {
  const primaryAccount = () => props.recap.accounts[0];
  const primaryLeft = () => leftPercentOf(primaryAccount()?.usedPercent);
  const resetText = () =>
    formatResetMoment(primaryAccount()?.resetsAt);
  const headerTitle = () =>
    props.mode === "exhausted"
      ? `${providerName(props.vendor)} · ${props.accountLabel ? t("quotaRecap.accountExhausted", { account: props.accountLabel }) : t("quotaRecap.allExhausted")}`
      : primaryAccount()?.identity ?? primaryAccount()?.label ?? providerName(props.vendor);

  const summaryText = () =>
    props.recap.totalTokens > 0
      ? t("quotaRecap.windowSummary", {
          hours: props.recap.windowHours,
          tokens: formatCompactTokens(props.recap.totalTokens),
          count: props.recap.consumerCount,
        })
      : t("quotaRecap.windowEmpty", { hours: props.recap.windowHours });

  const footerText = () => {
    if (props.mode === "exhausted") {
      return props.earliestResetAt
        ? t("quotaRecap.pausedResumeAt", { time: formatResetMoment(props.earliestResetAt) })
        : t("quotaRecap.pausedWaiting");
    }
    const next = props.recap.nextAccountLabel ?? "";
    const left =
      props.recap.nextAccountLeftPercent !== undefined
        ? t("quotaRecap.nextLeft", { pct: props.recap.nextAccountLeftPercent })
        : "";
    const moved = props.moved && props.moved > 0 ? t("quotaRecap.moved", { count: props.moved }) : "";
    return next ? t("quotaRecap.switchedTo", { next, left, moved }) : t("quotaRecap.switchedFallback", { moved });
  };

  return (
    <View
      testID={`recap-card-${props.id}`}
      style={{ borderCurve: "continuous" }}
      class={`w-full max-w-[620px] self-center gap-2.5 rounded-[16px] border-[0.5px] bg-card px-3.5 py-3 ${props.mode === "exhausted" ? "border-status-waiting/35" : "border-foreground/[0.08]"}`}
    >
      <View class="gap-1.5">
        <View class="flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <BrandMark vendor={props.vendor} size={14} />
            <Text
              class="shrink text-[13px] font-semibold text-foreground"
              style={{ numberOfLines: 1 }}
            >
              {headerTitle()}
            </Text>
            <If when={props.machineName}>
              {(host) => (
                <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {host()}
                </Text>
              )}
            </If>
          </View>
          <View class="shrink-0">
            <CopyButton
              testID={`recap-copy-${props.id}`}
              label={t("quotaRecap.copySummary")}
              copiedLabel={t("quotaRecap.copied")}
              text={() => buildCopySummary(props.headline, props.recap)}
            />
          </View>
        </View>

        <View class="flex-row flex-wrap items-center gap-x-2.5 gap-y-1">
          <If when={props.mode === "switched" && (primaryLeft() !== null || resetText().length > 0)}>
            <Text
              class="text-[12px] font-medium text-status-waiting"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {periodOf(primaryAccount())}{primaryLeft() !== null ? t("quotaRecap.periodLeft", { pct: primaryLeft() ?? 0 }) : ""}
              {resetText() ? ` · ${resetText()}` : ""}
            </Text>
          </If>
          <If when={props.mode === "switched" && primaryAccount()?.weeklyLeftPercent !== undefined}>
            <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              {t("quotaRecap.weeklyLeft", { pct: primaryAccount()!.weeklyLeftPercent ?? 0 })}
            </Text>
          </If>
          <If when={props.mode === "exhausted" && props.earliestResetAt}>
            <Text
              class="text-[12px] font-medium text-status-waiting"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {t("quotaRecap.resetAt", { prefix: props.accountLabel ? "" : t("quotaRecap.earliestPrefix"), time: formatResetMoment(props.earliestResetAt) })}
            </Text>
          </If>
          <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {summaryText()}
          </Text>
        </View>
      </View>

      <If when={props.mode === "exhausted" && props.recap.accounts.length > 0}>
        <ExhaustedAccountStrip
          accounts={props.recap.accounts}
          earliestResetAt={props.earliestResetAt}
        />
      </If>

      <If when={props.recap.topConsumers.length > 0}>
        <View class="gap-0.5">
          <Each of={props.recap.topConsumers} key={(item) => `${item.kind}:${item.id}`}>
            {(item, index) => (
              <View class="w-full">
                <If when={taskOf(item()) !== undefined}>
                  <ConsumerRow item={item()} index={index()} />
                </If>
                <If when={taskOf(item()) === undefined}>
                  <PlainConsumerRow item={item()} index={index()} />
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-2 border-t-[0.5px] border-foreground/[0.07] pt-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <StatusDot tone={props.mode === "exhausted" ? "waiting" : "running"} size={6} />
          <Text class="shrink text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {footerText()}
          </Text>
        </View>
        <Button
          testID={`recap-open-usage-${props.id}`}
          onPress={() => openSettings("usage")}
          class={`shrink-0 flex-row items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 ${FILL.idle} active:bg-foreground/[0.14]`}
        >
          <Text class="text-[13px] font-medium text-foreground">{t("quotaRecap.viewUsage")}</Text>
          <Icon name="chevron-right" size={12} tone="muted" />
        </Button>
      </View>
    </View>
  );
}

function RecapToggleButton(props: { testID: string; open: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityState={{ expanded: props.open }}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-6 flex-row items-center gap-1 rounded-[7px] pl-2 pr-1.5 ${HOVER_FADE} ${
        props.open
          ? "bg-foreground/[0.085] hover:bg-foreground/[0.12] active:bg-foreground/[0.14]"
          : "bg-foreground/[0.05] hover:bg-foreground/[0.085] active:bg-foreground/[0.12]"
      }`}
    >
      <Text class="text-[13px] font-medium text-foreground">{t("quotaRecap.turnUsage")}</Text>
      <FoldChevron open={props.open} ms={150} size={12} />
    </Button>
  );
}

export function RecapDisclosure(props: { open: boolean; trigger: JSX.Element; content: JSX.Element }) {
  const opacity = createAnimatedValue(props.open ? 1 : 0);
  effect(() => {
    const open = props.open;
    if (reduceMotion()) {
      opacity.set(open ? 1 : 0);
      return;
    }
    void opacity.timing(open ? 1 : 0, {
      duration: open ? 200 : 120,
      delay: open ? 40 : 0,
      easing: Easing.out(Easing.cubic),
    });
  });
  return (
    <Collapsible
      class="w-full"
      open={props.open}
      reveal
      content={
        <View style={{ opacity }} class="pt-2.5">
          {props.content}
        </View>
      }
    >
      {props.trigger}
    </Collapsible>
  );
}

export { CompactionSummaryDivider };

export function AccountSwitchedDivider(props: { id: string; notice: AccountSwitchedContent }) {
  const open = signal(false);
  const headline = () => accountSwitchedHeadline(props.notice);
  const markdown = () =>
    formatAccountSwitchSummaryMarkdown(
      {
        summary: props.notice.summary,
        limitedModel: props.notice.limitedModel,
        limitReason: props.notice.limitReason,
        recap: props.notice.recap,
      },
      getLocale(),
    );
  const hasSummary = () => markdown().length > 0 || props.notice.recap !== undefined;
  const footerLeft = () => {
    const recap = props.notice.recap;
    if (!recap || recap.totalTokens <= 0) return null;
    return t("quotaRecap.windowCompactUsed", {
      hours: recap.windowHours,
      tokens: formatCompactTokens(recap.totalTokens),
    });
  };
  return (
    <View class="w-full">
      <If when={hasSummary()}>
        <RecapDisclosure
          open={open()}
          trigger={
            <EventDivider testID={`account-switched-${props.id}`}>
              <BrandMark vendor={props.notice.vendor} size={14} />
              <Text testID={`recap-headline-${props.id}`} class="shrink text-[13px] text-muted-foreground">
                {headline()}
              </Text>
              <SummaryToggleButton
                testID={`recap-toggle-${props.id}`}
                open={open()}
                label={t("quotaRecap.summaryToggle")}
                onPress={() => open.set(!open())}
              />
            </EventDivider>
          }
          content={
            <SummaryMarkdownCard
              id={props.id}
              markdown={markdown() || headline()}
              footerLeft={footerLeft()}
              showViewUsage={props.notice.recap !== undefined}
            />
          }
        />
      </If>
      <If when={!hasSummary()}>
        <EventDivider testID={`account-switched-${props.id}`}>
          <BrandMark vendor={props.notice.vendor} size={14} />
          <Text testID={`recap-headline-${props.id}`} class="shrink text-[13px] text-muted-foreground">
            {headline()}
          </Text>
        </EventDivider>
      </If>
    </View>
  );
}

export function QuotaExhaustedDivider(props: { id: string; notice: QuotaExhaustedContent }) {
  const open = signal(false);
  const headline = () => quotaExhaustedHeadline(props.notice);
  return (
    <View class="w-full">
      <RecapDisclosure
        open={open()}
        trigger={
          <EventDivider testID={`quota-exhausted-${props.id}`}>
            <BrandMark vendor={props.notice.vendor} size={14} />
            <Text testID={`recap-headline-${props.id}`} class="shrink text-[13px] font-medium text-status-waiting">
              {headline()}
            </Text>
            <RecapToggleButton
              testID={`recap-toggle-${props.id}`}
              open={open()}
              onPress={() => open.set(!open())}
            />
          </EventDivider>
        }
        content={
          <UsageRecapCard
            id={props.id}
            vendor={props.notice.vendor}
            machineName={props.notice.machineName}
            headline={headline()}
            recap={props.notice.recap}
            mode="exhausted"
            accountLabel={props.notice.exhaustedAccountLabel}
            earliestResetAt={props.notice.earliestResetAt}
          />
        }
      />
    </View>
  );
}
