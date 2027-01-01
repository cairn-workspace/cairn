import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { AutomationRunRecord, AutomationRunStatus } from "../../../../../packages/shared/src/protocol/automations";
import { t, type I18nKey } from "../../i18n";
import { momentLabel } from "../../lib/automation-cadence";
import { automationRuns, loadAutomationRuns } from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { SkeletonRows } from "../../ui/loading";
import { StatusDot } from "../../ui/primitives";
import { SheetCard } from "../../ui/settings-parts";

type RunTone = "running" | "error" | "done" | "waiting";

const OUTCOMES: Record<AutomationRunStatus, { key: I18nKey; tone: RunTone }> = {
  accepted: { key: "automations.run.running", tone: "running" },
  started: { key: "automations.run.running", tone: "running" },
  completed: { key: "automations.run.completed", tone: "done" },
  no_update: { key: "automations.run.noUpdate", tone: "done" },
  failed: { key: "automations.run.failed", tone: "error" },
  timed_out: { key: "automations.run.timedOut", tone: "error" },
  paused_retry_cap: { key: "automations.run.failed", tone: "error" },
  paused_human_takeover: { key: "automations.run.takenOver", tone: "waiting" },
  skipped_running: { key: "automations.run.skippedRunning", tone: "waiting" },
  skipped_precheck: { key: "automations.run.skippedCheck", tone: "waiting" },
  skipped_filter: { key: "automations.run.skippedCheck", tone: "waiting" },
  duplicate: { key: "automations.run.skippedCheck", tone: "waiting" },
};

function runOutcome(status: AutomationRunStatus): { text: string; tone: RunTone } {
  const { key, tone } = OUTCOMES[status];
  return { text: t(key), tone };
}

function RunRow(props: { run: AutomationRunRecord }) {
  const open = signal(false);
  const outcome = () => runOutcome(props.run.status);
  const details = () => props.run.error ?? props.run.precheckOutput ?? "";
  return (
    <View testID={`automation-run-${props.run.id}`} class="gap-1.5 border-b-[0.5px] border-hairline py-2.5 last:border-b-0">
      <Button
        testID={`automation-run-toggle-${props.run.id}`}
        disabled={!details()}
        onPress={() => open.update((v) => !v)}
        class="flex-row items-center gap-2.5"
      >
        <StatusDot tone={outcome().tone} size={7} />
        <Text class="flex-1 text-[13px] text-foreground">{outcome().text}</Text>
        <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {momentLabel(props.run.createdAt)}
        </Text>
      </Button>
      <If when={open() && details()}>
        <Text
          testID={`automation-run-detail-${props.run.id}`}
          class={`pl-[17px] font-mono text-[11px] ${outcome().tone === "error" ? "text-status-error" : "text-muted-foreground"}`}
        >
          {details()}
        </Text>
      </If>
    </View>
  );
}

export function AutomationRuns(props: { scheduleId: string }) {
  effect(() => {
    void loadAutomationRuns(props.scheduleId);
  });
  const runs = () => {
    const held = automationRuns();
    return held.scheduleId === props.scheduleId ? held : { runs: null, error: null };
  };
  return (
    <View testID="automation-runs">
      <If when={runs().runs === null && !runs().error}>
        <SkeletonRows label={t("automations.loading")} count={2} />
      </If>
      <InlineErrorSlot
        testID="automation-runs-error"
        message={runs().error ? t("automations.loadError") : null}
        detail={runs().error ?? undefined}
        onRetry={() => void loadAutomationRuns(props.scheduleId)}
      />
      <If when={runs().runs?.length === 0}>
        <Text testID="automation-runs-empty" class="px-3.5 text-[13px] text-muted-foreground">{t("automations.runsEmpty")}</Text>
      </If>
      <If when={(runs().runs?.length ?? 0) > 0}>
        <SheetCard>
          <Each of={runs().runs ?? []} key={(run) => run.id}>
            {(run) => <RunRow run={run()} />}
          </Each>
        </SheetCard>
      </If>
    </View>
  );
}
