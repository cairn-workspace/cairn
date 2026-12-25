import { Text, View } from "nsh";
import type { HoldingUpdatesState } from "../api/types";
import { t } from "../i18n";
import type { WorkStep } from "../lib/work-trace";
import {
  activeView,
  bootstrapData,
  currentConversationId,
  flushingHoldingUpdates,
  flushThreadHoldingUpdates,
  holdingUpdates,
  loadCurrentMessages,
} from "../store/app-store";
import { MacButton } from "../ui/primitives";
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

function quietRuleLine(reason: HoldingUpdatesState["reason"]): string {
  if (reason === "away") return t("holdingUpdates.reason.away");
  if (reason === "concurrent_workers") return t("holdingUpdates.reason.concurrent_workers");
  return t("holdingUpdates.reason.active_chat");
}

function traceLabel(count: number): string {
  return count === 1
    ? t("holdingUpdates.traceLabelOne")
    : t("holdingUpdates.traceLabel", { count });
}

function eventTitle(event: NonNullable<HoldingUpdatesState["events"]>[number]): string {
  if (event.status === "failed") return event.title;
  const status =
    event.status === "stopped"
      ? t("holdingUpdates.status.stopped")
      : t("holdingUpdates.status.done");
  return `${event.title} · ${status}`;
}

export function buildHoldingTraceSteps(state: HoldingUpdatesState): WorkStep[] {
  const steps: WorkStep[] = [];
  for (const event of state.events ?? []) {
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

export function HoldingWorkTrace() {
  const held = () => activeThreadHoldingUpdates();
  return (
    <If when={held()}>
      {(state) => (
        <View class="pt-4">
          <WorkTraceDisclosure
            testID="holding-work-trace"
            triggerTestID="holding-work-trace-toggle"
            label={traceLabel(state().heldCount)}
            steps={buildHoldingTraceSteps(state())}
            collapsible
            header={
              <View testID="holding-work-trace-meta" class="flex-row items-center gap-2.5 pb-0.5">
                <Text testID="holding-work-trace-rule" class="text-[13px] text-muted-foreground">
                  {quietRuleLine(state().reason)}
                </Text>
                <MacButton
                  testID="holding-work-trace-flush"
                  label={flushingHoldingUpdates() ? t("holdingUpdates.flushing") : t("holdingUpdates.flushNow")}
                  disabled={flushingHoldingUpdates()}
                  class="px-2.5"
                  labelClass="text-[12px] font-medium"
                  onPress={() => {
                    void flushThreadHoldingUpdates().then((flushed) => {
                      if (flushed) void loadCurrentMessages();
                    });
                  }}
                />
              </View>
            }
          />
        </View>
      )}
    </If>
  );
}
