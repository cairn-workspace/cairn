import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo, HoldingUpdatesState } from "../api/types";
import { t } from "../i18n";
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

function pillLabel(count: number): string {
  return count === 1 ? t("holdingUpdates.pillOne") : t("holdingUpdates.pill", { count });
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
          width={268}
          estimatedHeight={224}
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
            </View>
            <View class="h-px bg-foreground/[0.08]" />
            <View class="gap-0.5">
              <SummaryMetricRow
                testID="holding-metric-done"
                label={t("holdingUpdates.group.done")}
                count={held().doneCount}
                state="check-circle"
                tone="muted"
              />
              <SummaryMetricRow
                testID="holding-metric-failed"
                label={t("holdingUpdates.group.failed")}
                count={held().failedCount}
                state="x-circle"
                tone="error"
              />
              <SummaryMetricRow
                testID="holding-metric-working"
                label={t("holdingUpdates.group.stillWorking")}
                count={held().stillWorkingCount}
                state="turning"
                tone="muted"
              />
              <SummaryMetricRow
                testID="holding-metric-needs-you"
                label={t("holdingUpdates.group.needsYou")}
                count={held().needsYouCount}
                state="help"
                tone="waiting"
              />
            </View>
            <View class="flex-row justify-end pt-0.5">
              <MacButton
                testID="holding-updates-popover-flush"
                disabled={flushingHoldingUpdates()}
                onPress={() => {
                  open.set(false);
                  void flushThreadHoldingUpdates();
                }}
              >
                {flushingHoldingUpdates() ? t("holdingUpdates.flushing") : t("holdingUpdates.flushNow")}
              </MacButton>
            </View>
          </View>
        </NativePopover>
      )}
    </If>
  );
}

export function TaskGroupHoldingStrip(props: { tasks: CairnTodo[] }) {
  const held = () => {
    const state = activeThreadHoldingUpdates();
    if (!state) return null;
    const ids = new Set(state.todoIds);
    const touchesGroup = props.tasks.some((item) => ids.has(item.id));
    return touchesGroup ? state : null;
  };
  const summaryText = (state: HoldingUpdatesState) =>
    state.stillWorkingCount > 0
      ? t("holdingUpdates.stripSummary", { held: state.heldCount, working: state.stillWorkingCount })
      : t("holdingUpdates.stripSummaryOnly", { held: state.heldCount });

  return (
    <If when={held()}>
      {(state) => (
        <View
          testID="task-group-holding-bar"
          class="flex-row items-center justify-between gap-2 rounded-[10px] border-[0.5px] border-foreground/[0.06] bg-foreground/[0.035] px-3 py-1.5"
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Icon name="clock" size={12} tone="muted" />
            <Text
              testID="task-group-holding-text"
              class="min-w-0 flex-1 text-[12px] text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {summaryText(state())}
            </Text>
          </View>
          <Button
            testID="task-group-holding-flush"
            disabled={flushingHoldingUpdates()}
            onPress={() => void flushThreadHoldingUpdates()}
            class={`shrink-0 rounded-md px-2 py-0.5 active:bg-foreground/[0.14] ${FILL.idle}`}
          >
            <Text class="text-[12px] font-medium text-foreground">
              {flushingHoldingUpdates() ? t("holdingUpdates.flushing") : t("holdingUpdates.flushNow")}
            </Text>
          </Button>
        </View>
      )}
    </If>
  );
}
