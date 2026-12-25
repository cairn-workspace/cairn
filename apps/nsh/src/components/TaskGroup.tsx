import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { phaseTone } from "../lib/format";
import { mergeState, taskStanding, withLatinSpaces } from "../lib/task-standing";
import { closingWords, type ThreadReport, waitsForOwner } from "../lib/thread-reports";
import { reportsTitle } from "../lib/trace-text";
import { activeTodos, taskSteps, traceLocale } from "../store/app-store";
import { type BrandToneKey, EngineMark, hasEngineMark, Icon } from "../ui/icons";
import { ShimmerText } from "../ui/loading";
import { CARD_ROW } from "../ui/notice-card";
import { type SignState, StateSign } from "../ui/state-sign";
import { FILL } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";

const ROW_WIDTH = 361;
const ONE_LINE = { numberOfLines: 1 } as const;

function liveStep(todo: CairnTodo): string {
  return phaseTone(todo.phase) === "running" && !todo.waitingOn && !todo.quotaWait ? (taskSteps()[todo.oarSessionId ?? ""] ?? "") : "";
}

export function signOf(todo: CairnTodo): { state: SignState; tone: BrandToneKey } {
  const tone = phaseTone(todo.phase);
  if (todo.waitingOn || todo.quotaWait || mergeState(todo) === "queued") return { state: "still", tone: "muted" };
  if (tone === "running" || mergeState(todo) === "shipping") return { state: "turning", tone: "muted" };
  if (tone === "waiting") return { state: "help", tone };
  if (tone === "error") return { state: "x-circle", tone };
  if (todo.phase === "queued" && todo.section !== "up_next") return { state: "turning", tone: "muted" };
  if (todo.phase === "todo" || todo.phase === "queued") return { state: "still", tone: "muted" };
  return { state: todo.phase === "done" ? "check-circle" : "minus-circle", tone: "muted" };
}

const COMMAND_LEAD = /^(\u200e?(?:(?:正在)?运行命令|Running command)\s+)(.+)$/;

function splitCommandDetail(text: string): { lead: string; cmd: string } | null {
  const match = COMMAND_LEAD.exec(text);
  return match ? { lead: match[1]!, cmd: match[2]! } : null;
}

function TaskCard(props: {
  testID: string;
  todo: Pick<CairnTodo, "id" | "title" | "projectId"> & Partial<CairnTodo>;
  detail: string;
  sign: { state: SignState; tone: BrandToneKey };
  calm?: boolean;
}) {
  const t = () => props.todo;
  const moving = () => props.sign.state === "turning";
  const shimmer = () => moving() && !props.calm;
  const command = () => splitCommandDetail(props.detail);
  const runtime = () => t().execution?.runtime;
  return (
    <View style={CARD_ROW.shape} class={CARD_ROW.fill}>
      <Button
        testID={`${props.testID}-${t().id}`}
        accessibilityLabel={`${t().title}，${props.detail}`}
        onPress={() => openTask(t())}
        onContextMenu={(e) => {
          const known = activeTodos().find((todo) => todo.id === t().id);
          if (known) openTaskMenu(known, e);
        }}
        style={{ ...CARD_ROW.shape, paddingLeft: 11.5, paddingRight: 11.5, gap: 7.5 }}
        class={`h-[55px] w-full flex-row items-start border-[0.5px] border-line pt-2 ${FILL.press}`}
      >
        <View class="h-[19px] shrink-0 justify-center">
          <If when={hasEngineMark(runtime())}>
            <View testID={`task-agent-${runtime()}`}>
              <EngineMark runtime={runtime()} size={15} />
            </View>
          </If>
          <If when={!hasEngineMark(runtime())}>
            <Icon name="message" size={15} tone="muted" />
          </If>
        </View>
        <View class="min-w-0 flex-1">
          <Text class={CARD_ROW.title} style={ONE_LINE}>
            {withLatinSpaces(t().title)}
          </Text>
          <If when={shimmer()}>
            <ShimmerText testID={`${props.testID}-line-${t().id}`} class={CARD_ROW.detail} style={ONE_LINE}>
              {props.detail}
            </ShimmerText>
          </If>
          <If when={!shimmer()}>
            <Text testID={`${props.testID}-line-${t().id}`} class={CARD_ROW.detail} style={ONE_LINE}>
              <If when={command()}>
                {(parts) => (
                  <>
                    {parts().lead}
                    <Text class="font-mono text-note" style={{ fontVariant: ["tabular-nums"] }}>
                      {parts().cmd}
                    </Text>
                  </>
                )}
              </If>
              <If when={!command()}>{props.detail}</If>
            </Text>
          </If>
        </View>
        <View testID={`${props.testID}-state-${t().id}`} class="h-[19px] w-4 shrink-0 justify-center">
          <StateSign state={props.sign.state} tone={props.sign.tone} calm={props.calm} />
        </View>
      </Button>
    </View>
  );
}

export function TaskGroup(props: { tasks: CairnTodo[] }) {
  const calm = () => props.tasks.filter((t) => signOf(t).state === "turning").length > 1;
  return (
    <View testID="task-group" class="max-w-full gap-1.5" style={{ width: ROW_WIDTH }}>
      <Each of={props.tasks} key={(t) => t.id}>
        {(t) => (
          <TaskCard testID="started-task" todo={t()} detail={withLatinSpaces(liveStep(t()) || taskStanding(t()))} sign={signOf(t())} calm={calm()} />
        )}
      </Each>
    </View>
  );
}

const REPORT_SIGN: Record<ThreadReport["phase"], { state: SignState; tone: BrandToneKey; words: string }> = {
  done: { state: "check-circle", tone: "muted", words: "已完成" },
  review: { state: "check-circle", tone: "muted", words: "做完了，等你看" },
  failed: { state: "x-circle", tone: "error", words: "没有做成" },
  "needs-you": { state: "check-circle", tone: "muted", words: "问过你，已经继续" },
};

export function ThreadReports(props: { reports: ThreadReport[] }) {
  const todoOf = (report: ThreadReport) => activeTodos().find((t) => t.id === report.todoId);
  const waiting = (report: ThreadReport) => waitsForOwner(report, todoOf(report));
  const count = (which: (report: ThreadReport) => boolean) => props.reports.filter(which).length;
  return (
    <View testID="thread-reports" class="w-full gap-2">
      <Text testID="thread-reports-title" class="text-read text-muted-foreground">
        {reportsTitle({ all: props.reports.length, failed: count((r) => r.phase === "failed"), waiting: count(waiting) }, traceLocale())}
      </Text>
      <View class="max-w-full gap-1.5" style={{ width: ROW_WIDTH }}>
        <Each of={props.reports} key={(r) => r.todoId}>
          {(r) => (
            <TaskCard
              testID="task-report"
              todo={todoOf(r()) ?? { id: r().todoId, title: r().title, projectId: null }}
              detail={withLatinSpaces(closingWords(r()) || (waiting(r()) ? "在等你回答" : REPORT_SIGN[r().phase].words))}
              sign={waiting(r()) ? { state: "help", tone: "waiting" } : REPORT_SIGN[r().phase]}
            />
          )}
        </Each>
      </View>
    </View>
  );
}
