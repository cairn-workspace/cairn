import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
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
  formatTimeShort,
  providerName,
  quotaExhaustedHeadline,
} from "../lib/format";
import { bootstrapData, openSettings } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { BrandMark, Icon } from "../ui/icons";
import { StatusDot } from "../ui/primitives";
import { openTask } from "../ui/task-menu";

const BAR_FILLS = ["bg-heat-4", "bg-heat-3", "bg-heat-2"] as const;

function leftPercentOf(used?: number): number | null {
  if (used === undefined || !Number.isFinite(used)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - used)));
}

function buildCopySummary(headline: string, recap: QuotaUsageRecap): string {
  const lines = [headline];
  if (recap.totalTokens > 0) {
    lines.push(`本 ${recap.windowHours} 小时窗口消耗 ${formatCompactTokens(recap.totalTokens)} tokens（${recap.turns} 轮）`);
    for (const item of recap.topConsumers) {
      lines.push(`- ${item.title}：${formatCompactTokens(item.totalTokens)}（${item.sharePercent}%）`);
    }
  }
  return lines.join("\n");
}

function openConsumerTask(item: QuotaRecapConsumer) {
  if (item.kind !== "task") return;
  const todo = bootstrapData()?.todos?.find((t) => t.id === item.id);
  if (todo) openTask(todo);
}

function ProportionalBar(props: { percent: number; fillClass: string }) {
  const filled = () => Math.max(2, Math.min(100, Math.round(props.percent)));
  const rest = () => Math.max(0, 100 - filled());
  return (
    <View class="h-[5px] w-full flex-row overflow-hidden rounded-full bg-foreground/[0.07]">
      <View class={`h-[5px] rounded-full ${props.fillClass}`} style={{ flexGrow: filled(), flexBasis: 0 }} />
      <If when={rest() > 0}>
        <View style={{ flexGrow: rest(), flexBasis: 0 }} />
      </If>
    </View>
  );
}

function ConsumerRow(props: { item: QuotaRecapConsumer; index: number }) {
  const fill = () => BAR_FILLS[Math.min(props.index, BAR_FILLS.length - 1)]!;
  const content = () => (
    <View class="w-full gap-1.5">
      <View class="flex-row items-center justify-between gap-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text class="shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {props.item.title}
          </Text>
          <If when={props.item.model}>
            {(model) => (
              <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {model()}
              </Text>
            )}
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <Text class="text-[12.5px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {formatCompactTokens(props.item.totalTokens)}
          </Text>
          <Text
            class="w-[34px] text-right text-[12.5px] font-semibold text-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {props.item.sharePercent}%
          </Text>
        </View>
      </View>
      <ProportionalBar percent={props.item.sharePercent} fillClass={fill()} />
    </View>
  );

  return (
    <Button
      testID={`recap-consumer-${props.item.id}`}
      onPress={() => openConsumerTask(props.item)}
      class="w-full rounded-[8px] px-2 py-1.5 hover:bg-foreground/[0.04] active:bg-foreground/[0.08]"
    >
      {content()}
    </Button>
  );
}

function CoordinatorConsumerRow(props: { item: QuotaRecapConsumer; index: number }) {
  const fill = () => BAR_FILLS[Math.min(props.index, BAR_FILLS.length - 1)]!;
  return (
    <View testID={`recap-consumer-${props.item.id}`} class="w-full gap-1.5 px-2 py-1.5">
      <View class="flex-row items-center justify-between gap-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Text class="shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {props.item.title}
          </Text>
          <If when={props.item.model}>
            {(model) => (
              <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {model()}
              </Text>
            )}
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <Text class="text-[12.5px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {formatCompactTokens(props.item.totalTokens)}
          </Text>
          <Text
            class="w-[34px] text-right text-[12.5px] font-semibold text-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {props.item.sharePercent}%
          </Text>
        </View>
      </View>
      <ProportionalBar percent={props.item.sharePercent} fillClass={fill()} />
    </View>
  );
}

function ExhaustedAccountStrip(props: { accounts: readonly QuotaRecapAccount[]; earliestResetAt?: string }) {
  return (
    <View class="flex-row flex-wrap rounded-[9px] border-[0.5px] border-foreground/[0.065] bg-background py-2.5">
      <Each of={props.accounts} key={(a) => a.accountId}>
        {(acct, index) => {
          const isEarliest = () => Boolean(props.earliestResetAt && acct().resetsAt === props.earliestResetAt);
          const resetLabel = () => (acct().resetsAt ? formatTimeShort(acct().resetsAt) : "");
          return (
            <View
              class={`min-w-[200px] flex-1 gap-1.5 px-3 ${index() > 0 ? "border-l-[0.5px] border-foreground/[0.08]" : ""}`}
            >
              <View class="flex-row items-center justify-between gap-2">
                <Text class="shrink text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {acct().label}
                </Text>
                <If when={resetLabel().length > 0}>
                  <Text
                    class={`text-[11px] font-medium ${isEarliest() ? "text-status-waiting" : "text-muted-foreground"}`}
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {resetLabel()}
                    {isEarliest() ? " 最早" : " 重置"}
                  </Text>
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <Text class="text-[11px] text-muted-foreground">{acct().windowLabel ?? "5 小时窗口"}</Text>
                <View class="h-[5px] flex-1 overflow-hidden rounded-full bg-foreground/[0.09]">
                  <View class="h-[5px] w-0 rounded-full bg-status-waiting" />
                </View>
                <Text class="text-[11px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                  剩 0%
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
}) {
  const primaryAccount = () => props.recap.accounts[0];
  const primaryLeft = () => leftPercentOf(primaryAccount()?.usedPercent);
  const resetText = () => (primaryAccount()?.resetsAt ? formatTimeShort(primaryAccount()!.resetsAt) : "");
  const headerTitle = () =>
    props.mode === "exhausted"
      ? `${providerName(props.vendor)} · 全部账号已用完`
      : primaryAccount()?.identity ?? primaryAccount()?.label ?? providerName(props.vendor);

  const footerText = () => {
    if (props.mode === "exhausted") {
      return props.earliestResetAt
        ? `任务已暂停，预计 ${formatTimeShort(props.earliestResetAt)} 自动继续`
        : "任务已暂停，等待额度恢复后自动继续";
    }
    const next = props.recap.nextAccountLabel ?? "";
    const left =
      props.recap.nextAccountLeftPercent !== undefined
        ? `（5 小时 剩 ${props.recap.nextAccountLeftPercent}%）`
        : "";
    const moved = props.moved && props.moved > 0 ? ` · ${props.moved} 个任务未中断` : "";
    return next ? `已切至 ${next}${left}${moved}` : `已切换备用账号${moved}`;
  };

  return (
    <View
      testID={`recap-card-${props.id}`}
      style={{ borderCurve: "continuous" }}
      class={`w-full max-w-[620px] self-center gap-2.5 rounded-[13px] border-[0.5px] bg-card px-3.5 py-3 ${props.mode === "exhausted" ? "border-status-waiting/35" : "border-foreground/[0.08]"}`}
    >
      <View class="flex-row items-center justify-between gap-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <BrandMark vendor={props.vendor} size={14} />
          <Text class="shrink text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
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
        <View class="shrink-0 flex-row items-center gap-2.5">
          <If when={props.mode === "switched" && (primaryLeft() !== null || resetText().length > 0)}>
            <Text class="text-[12px] font-medium text-status-waiting" style={{ fontVariant: ["tabular-nums"] }}>
              5 小时{primaryLeft() !== null ? ` 剩 ${primaryLeft()}%` : ""}
              {resetText() ? ` · ${resetText()}` : ""}
            </Text>
          </If>
          <If when={props.mode === "switched" && primaryAccount()?.weeklyLeftPercent !== undefined}>
            <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
              7 天 剩 {primaryAccount()!.weeklyLeftPercent}%
            </Text>
          </If>
          <If when={props.mode === "exhausted" && props.earliestResetAt}>
            <Text class="text-[12px] font-medium text-status-waiting" style={{ fontVariant: ["tabular-nums"] }}>
              最早 {formatTimeShort(props.earliestResetAt)} 重置
            </Text>
          </If>
          <CopyButton
            testID={`recap-copy-${props.id}`}
            label="复制本轮用量摘要"
            copiedLabel="已复制"
            text={() => buildCopySummary(props.headline, props.recap)}
          />
        </View>
      </View>

      <If when={props.mode === "exhausted" && props.recap.accounts.length > 0}>
        <ExhaustedAccountStrip accounts={props.recap.accounts} earliestResetAt={props.earliestResetAt} />
      </If>

      <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
        {props.recap.totalTokens > 0
          ? `本 ${props.recap.windowHours} 小时窗口消耗 · ${formatCompactTokens(props.recap.totalTokens)} tokens · ${props.recap.turns} 轮`
          : `本 ${props.recap.windowHours} 小时窗口暂无已记录 token 消耗`}
      </Text>

      <If when={props.recap.topConsumers.length > 0}>
        <View class="gap-0.5">
          <Each of={props.recap.topConsumers} key={(item) => `${item.kind}:${item.id}`}>
            {(item, index) => (
              <View class="w-full">
                <If when={item().kind === "task"}>
                  <ConsumerRow item={item()} index={index()} />
                </If>
                <If when={item().kind !== "task"}>
                  <CoordinatorConsumerRow item={item()} index={index()} />
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>

      <View class="flex-row items-center justify-between gap-2 border-t-[0.5px] border-foreground/[0.07] pt-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <StatusDot tone={props.mode === "exhausted" ? "waiting" : "running"} size={6} />
          <Text class="shrink text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {footerText()}
          </Text>
        </View>
        <Button
          testID={`recap-open-usage-${props.id}`}
          onPress={() => openSettings("usage")}
          class="shrink-0 flex-row items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 hover:bg-foreground/[0.05] active:bg-foreground/[0.1]"
        >
          <Text class="text-[12.5px] font-medium text-foreground">查看用量</Text>
          <Icon name="chevron-right" size={12} tone="muted" />
        </Button>
      </View>
    </View>
  );
}

export function AccountSwitchedDivider(props: { id: string; notice: AccountSwitchedContent }) {
  const open = signal(false);
  const headline = () => accountSwitchedHeadline(props.notice);
  return (
    <View class="w-full gap-2.5">
      <EventDivider testID={`account-switched-${props.id}`}>
        <BrandMark vendor={props.notice.vendor} size={14} />
        <Text class="text-[13px] text-muted-foreground">{headline()}</Text>
        <If when={props.notice.recap}>
          <DividerAction
            testID={`recap-toggle-${props.id}`}
            label={open() ? "收起" : "查看本轮用量"}
            onPress={() => open.set(!open())}
          />
        </If>
      </EventDivider>
      <If when={open() && props.notice.recap}>
        <UsageRecapCard
          id={props.id}
          vendor={props.notice.vendor}
          machineName={props.notice.machineName}
          headline={headline()}
          recap={props.notice.recap!}
          mode="switched"
          moved={props.notice.moved}
        />
      </If>
    </View>
  );
}

export function QuotaExhaustedDivider(props: { id: string; notice: QuotaExhaustedContent }) {
  const open = signal(false);
  const headline = () => quotaExhaustedHeadline(props.notice);
  return (
    <View class="w-full gap-2.5">
      <EventDivider testID={`quota-exhausted-${props.id}`}>
        <BrandMark vendor={props.notice.vendor} size={14} />
        <Text class="text-[13px] font-medium text-status-waiting">{headline()}</Text>
        <DividerAction
          testID={`recap-toggle-${props.id}`}
          label={open() ? "收起" : "查看本轮用量"}
          onPress={() => open.set(!open())}
        />
      </EventDivider>
      <If when={open()}>
        <UsageRecapCard
          id={props.id}
          vendor={props.notice.vendor}
          machineName={props.notice.machineName}
          headline={headline()}
          recap={props.notice.recap}
          mode="exhausted"
          earliestResetAt={props.notice.earliestResetAt}
        />
      </If>
    </View>
  );
}
