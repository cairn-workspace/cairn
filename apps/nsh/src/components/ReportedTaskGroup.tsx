import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { type ThreadReportItem, type ThreadReportPhase } from "../lib/reported-tasks";
import { reportFallbackLine, reportedBackHeading } from "../lib/trace-text";
import { withLatinSpaces } from "../lib/task-standing";
import { bootstrapData, openTaskTab, selectView, traceLocale } from "../store/app-store";
import { type BrandToneKey, EngineMark, hasEngineMark, Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";
import { type SignState, StateSign } from "../ui/state-sign";
import { FILL } from "../ui/surface-tokens";
import { openTask } from "../ui/task-menu";

const ROW_WIDTH = 361;
const ONE_LINE = { numberOfLines: 1 } as const;

type ReportGroupKey = "done" | "failed" | "needs-you" | "working";

const GROUP_ORDER: ReadonlyArray<{
  key: ReportGroupKey;
  state: SignState;
  tone: BrandToneKey;
}> = [
  { key: "done", state: "check-circle", tone: "muted" },
  { key: "failed", state: "x-circle", tone: "error" },
  { key: "needs-you", state: "help", tone: "waiting" },
  { key: "working", state: "turning", tone: "muted" },
];

function groupKeyOf(phase: ThreadReportPhase): ReportGroupKey {
  if (phase === "failed") return "failed";
  if (phase === "needs-you" || phase === "review") return "needs-you";
  if (phase === "working") return "working";
  return "done";
}

function groupLabel(key: ReportGroupKey): string {
  if (key === "failed") return t("holdingUpdates.status.failed");
  if (key === "needs-you") return t("holdingUpdates.status.needsYou");
  if (key === "working") return t("holdingUpdates.status.working");
  return t("holdingUpdates.status.done");
}

function reportSign(phase: ThreadReportPhase): { state: SignState; tone: BrandToneKey } {
  if (phase === "failed") return { state: "x-circle", tone: "error" };
  if (phase === "needs-you") return { state: "help", tone: "waiting" };
  if (phase === "review") return { state: "check-circle", tone: "waiting" };
  if (phase === "working") return { state: "turning", tone: "muted" };
  return { state: "check-circle", tone: "muted" };
}

function openReportedTask(report: ThreadReportItem) {
  const found = bootstrapData()?.todos.find((item) => item.id === report.todoId);
  if (found) {
    openTask(found);
    return;
  }
  selectView({ kind: "worker", todoId: report.todoId });
  openTaskTab({ id: report.todoId, title: report.title, projectId: null });
}

function ReportedTaskRow(props: { report: ThreadReportItem }) {
  const r = () => props.report;
  const sign = () => reportSign(r().phase);
  const detail = () => withLatinSpaces(r().line || reportFallbackLine(r().phase, traceLocale()));
  const runtime = () =>
    bootstrapData()?.todos.find((item) => item.id === r().todoId)?.execution?.runtime;
  return (
    <View style={CARD_ROW.shape} class={CARD_ROW.fill}>
      <Button
        testID={`reported-task-${r().todoId}`}
        accessibilityLabel={`${r().title}, ${detail()}`}
        onPress={() => openReportedTask(r())}
        style={{ ...CARD_ROW.shape, paddingLeft: 11.5, paddingRight: 11.5, gap: 7.5 }}
        class={`h-[55px] w-full flex-row items-start border-[0.5px] border-foreground/[0.06] pt-2 active:bg-foreground/[0.14] ${FILL.idle}`}
      >
        <View class="h-[19px] shrink-0 justify-center">
          <If when={hasEngineMark(runtime())}>
            <View testID={`reported-task-agent-${r().todoId}`}>
              <EngineMark runtime={runtime()} size={15} />
            </View>
          </If>
          <If when={!hasEngineMark(runtime())}>
            <Icon name="git-branch" size={15} tone="muted" />
          </If>
        </View>
        <View class="min-w-0 flex-1">
          <Text class={CARD_ROW.title} style={ONE_LINE}>
            {withLatinSpaces(r().title)}
          </Text>
          <Text testID={`reported-task-line-${r().todoId}`} class={CARD_ROW.detail} style={ONE_LINE}>
            {detail()}
          </Text>
        </View>
        <View testID={`reported-task-state-${r().todoId}`} class="h-[19px] w-4 shrink-0 justify-center">
          <StateSign state={sign().state} tone={sign().tone} />
        </View>
      </Button>
    </View>
  );
}

export function ReportedTaskGroup(props: { reports: ThreadReportItem[] }) {
  const groups = () =>
    GROUP_ORDER.map((meta) => ({
      ...meta,
      items: props.reports.filter((item) => groupKeyOf(item.phase) === meta.key),
    })).filter((group) => group.items.length > 0);
  return (
    <View testID="reported-task-group" class="max-w-full gap-2" style={{ width: ROW_WIDTH }}>
      <Text testID="reported-tasks-heading" class="text-[13px] text-muted-foreground">
        {reportedBackHeading(props.reports.length, traceLocale())}
      </Text>
      <Each of={groups()} key={(group) => group.key}>
        {(group) => (
          <View class="gap-1.5">
            <View
              testID={`reported-group-label-${group().key}`}
              class="flex-row items-center gap-1.5 px-0.5"
            >
              <StateSign state={group().state} tone={group().tone} />
              <Text class="text-[12px] font-medium text-muted-foreground">
                {groupLabel(group().key)}
              </Text>
              <Text
                class="text-[12px] text-muted-foreground/70"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {String(group().items.length)}
              </Text>
            </View>
            <Each of={group().items} key={(item) => item.todoId}>
              {(item) => <ReportedTaskRow report={item()} />}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}
