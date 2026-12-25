import { signal, Text, View } from "nsh";
import type { HoldingUpdatesState } from "../api/types";
import { t } from "../i18n";
import type { WorkStep } from "../lib/work-trace";
import {
  activeView,
  appZoom,
  bootstrapData,
  currentConversationId,
  flushingHoldingUpdates,
  flushThreadHoldingUpdates,
  holdingUpdates,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { MacButton, NativePopover, NativePressButton } from "../ui/primitives";
import { StateSign } from "../ui/state-sign";
import { FILL } from "../ui/surface-tokens";
import { WorkTraceDisclosure } from "./WorkTrace";

export function activeThreadHoldingUpdates(): HoldingUpdatesState | null {
  if (activeView().kind === "worker") return null;
  const convId = currentConversationId();
  const fromBootstrap = convId
    ? (bootstrapData()?.chiefThreads.find((th) => th.id === convId)?.holdingUpdates ?? null)
    : null;
  const current = fromBootstrap ?? holdingUpdates();
  return current && current.heldCount > 0 ? current : null;
}

function reasonCopy(reason: HoldingUpdatesState["reason"]): string {
  if (reason === "away") return t("holdingUpdates.reason.away");
  if (reason === "concurrent_workers") return t("holdingUpdates.reason.concurrent_workers");
  return t("holdingUpdates.reason.active_chat");
}

function ruleCopy(rule?: string): string | null {
  if (rule === "rule1_refocus_after_30m") return t("holdingUpdates.rule.rule1_refocus_after_30m");
  if (rule === "rule2_focused_idle_30m") return t("holdingUpdates.rule.rule2_focused_idle_30m");
  if (rule === "rule3_user_message") return t("holdingUpdates.rule.rule3_user_message");
  if (rule === "focus_change") return t("holdingUpdates.rule.focus_change");
  if (rule === "activity_resume") return t("holdingUpdates.rule.activity_resume");
  if (rule === "initial") return t("holdingUpdates.rule.initial");
  return null;
}

function pillLabel(count: number): string {
  return count === 1 ? t("holdingUpdates.pillOne") : t("holdingUpdates.pill", { count });
}

function traceLabel(state: HoldingUpdatesState): string {
  const reason = reasonCopy(state.reason);
  return state.heldCount === 1
    ? t("holdingUpdates.traceLabelOne", { reason })
    : t("holdingUpdates.traceLabel", { count: state.heldCount, reason });
}

function eventTitle(event: NonNullable<HoldingUpdatesState["events"]>[number]): string {
  if (event.status === "failed") return event.title;
  const status =
    event.status === "stopped"
      ? t("holdingUpdates.status.failed")
      : t("holdingUpdates.status.done");
  return `${event.title} · ${status}`;
}

export function buildHoldingTraceSteps(state: HoldingUpdatesState): WorkStep[] {
  const matchedRule = ruleCopy(state.presenceRule);
  const steps: WorkStep[] = [
    {
      key: "holding-rule",
      kind: "tool",
      title: t("holdingUpdates.traceRuleTitle"),
      description: `${t("holdingUpdates.traceRuleTitle")}: ${matchedRule ?? reasonCopy(state.reason)}`,
      detail: [
        reasonCopy(state.reason),
        matchedRule ? `rule=${state.presenceRule}` : "",
        `presence=${state.presence}`,
      ]
        .filter(Boolean)
        .join("\n"),
      status: "completed",
      icon: "plug",
    },
  ];
  const events = state.events ?? [];
  for (const event of events) {
    steps.push({
      key: `holding-wake-${event.todoId}`,
      kind: "tool",
      title: t("holdingUpdates.traceWakeTitle"),
      description: eventTitle(event),
      input: `worker_wake · todo:${event.todoId}`,
      detail: event.detail?.trim() || event.status,
      status: event.status === "failed" ? "failed" : "completed",
      startedAt: event.receivedAt,
      icon: "git-branch",
    });
  }
  return steps;
}

function SummaryMetricRow(props: {
  testID: string;
  label: string;
  count: number;
  state: "check-circle" | "x-circle" | "turning" | "help";
  tone: "muted" | "error" | "waiting";
}) {
  return (
    <View testID={props.testID} class="h-7 flex-row items-center justify-between px-1">
      <View class="flex-row items-center gap-2">
        <StateSign state={props.state} tone={props.tone} />
        <Text class="text-[13px] text-foreground">{props.label}</Text>
      </View>
      <Text class="text-[12.5px] font-medium text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
        {String(props.count)}
      </Text>
    </View>
  );
}

export function HoldingUpdatesPill() {
  const open = signal(false);
  const state = () => activeThreadHoldingUpdates();

  return (
    <If when={state()}>
      {(held) => (
        <NativePopover
          testID="holding-updates-popover"
          zoom={appZoom()}
          open={open()}
          onOpenChange={(next) => open.set(next)}
          width={300}
          estimatedHeight={320}
          placement="bottom"
          align="end"
          offset={6}
          trigger={({ measure, toggle, warmAnchor }) => (
            <NativePressButton
              testID="holding-updates-pill"
              active={open()}
              onHover={warmAnchor}
              onPressDown={toggle}
              accessibilityLabel={pillLabel(held().heldCount)}
              class={`h-7 flex-row items-center gap-1.5 rounded-full border-[0.5px] border-foreground/[0.08] bg-foreground/[0.04] px-2.5 ${FILL.idle}`}
            >
              {measure}
              <Icon name="clock" size={12} tone="muted" />
              <Text testID="holding-updates-pill-label" class="text-[12px] font-medium text-muted-foreground">
                {pillLabel(held().heldCount)}
              </Text>
            </NativePressButton>
          )}
        >
          <View class="gap-2.5 p-3">
            <View class="gap-0.5">
              <Text class="text-[13.5px] font-medium text-foreground">{t("holdingUpdates.title")}</Text>
              <Text testID="holding-updates-reason" class="text-[12px] text-muted-foreground">
                {reasonCopy(held().reason)}
              </Text>
              <If when={ruleCopy(held().presenceRule)}>
                {(rule) => (
                  <Text testID="holding-updates-rule" class="text-[11.5px] font-mono text-muted-foreground/80">
                    {rule()}
                  </Text>
                )}
              </If>
            </View>
            <View class="h-px bg-foreground/[0.08]" />
            <View class="gap-0.5">
              <SummaryMetricRow
                testID="holding-metric-done"
                label={t("holdingUpdates.status.done")}
                count={held().doneCount}
                state="check-circle"
                tone="muted"
              />
              <SummaryMetricRow
                testID="holding-metric-failed"
                label={t("holdingUpdates.status.failed")}
                count={held().failedCount}
                state="x-circle"
                tone="error"
              />
              <SummaryMetricRow
                testID="holding-metric-working"
                label={t("holdingUpdates.status.working")}
                count={held().stillWorkingCount}
                state="turning"
                tone="muted"
              />
              <SummaryMetricRow
                testID="holding-metric-needs-you"
                label={t("holdingUpdates.status.needsYou")}
                count={held().needsYouCount}
                state="help"
                tone="waiting"
              />
            </View>
            <If when={(held().events?.length ?? 0) > 0}>
              <View class="h-px bg-foreground/[0.08]" />
              <View testID="holding-updates-trace-list" class="gap-1.5">
                <Text class="text-[11.5px] font-medium text-muted-foreground">
                  {t("holdingUpdates.traceEventsHeading")}
                </Text>
                <Each of={held().events ?? []} key={(ev) => ev.todoId}>
                  {(ev) => (
                    <View
                      testID={`holding-wake-event-${ev().todoId}`}
                      class="flex-row items-start gap-2 rounded-md bg-foreground/[0.035] px-2 py-1.5"
                    >
                      <View class="mt-0.5 shrink-0">
                        <StateSign
                          state={ev().status === "failed" || ev().status === "stopped" ? "x-circle" : "check-circle"}
                          tone={ev().status === "failed" || ev().status === "stopped" ? "error" : "muted"}
                        />
                      </View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                          {ev().title}
                        </Text>
                        <If when={Boolean(ev().detail)}>
                          <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {ev().detail}
                          </Text>
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-row justify-end pt-0.5">
              <MacButton
                testID="holding-updates-popover-flush"
                label={flushingHoldingUpdates() ? t("holdingUpdates.flushing") : t("holdingUpdates.flushNow")}
                disabled={flushingHoldingUpdates()}
                onPress={() => {
                  open.set(false);
                  void flushThreadHoldingUpdates();
                }}
              />
            </View>
          </View>
        </NativePopover>
      )}
    </If>
  );
}

export function HoldingWorkTrace() {
  const held = () => activeThreadHoldingUpdates();
  return (
    <If when={held()}>
      {(state) => (
        <WorkTraceDisclosure
          testID="holding-work-trace"
          triggerTestID="holding-work-trace-toggle"
          label={traceLabel(state())}
          steps={buildHoldingTraceSteps(state())}
          collapsible
        />
      )}
    </If>
  );
}
