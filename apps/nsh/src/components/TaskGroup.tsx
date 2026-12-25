import { enUS } from "../i18n/en-US";
import { zhCN } from "../i18n/zh-CN";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { phaseTone } from "../lib/format";
import { mergeState, taskStanding, withLatinSpaces } from "../lib/task-standing";
import { taskSteps } from "../store/app-store";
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

const COMMAND_LEADS = [zhCN["taskGroup.runningCommand"], enUS["taskGroup.runningCommand"]];

function splitCommandDetail(text: string): { lead: string; cmd: string } | null {
  const prefix = text.startsWith("\u200e") ? "\u200e" : "";
  const rest = prefix ? text.slice(1) : text;
  for (const label of COMMAND_LEADS) {
    if (!rest.startsWith(label)) continue;
    const after = rest.slice(label.length);
    const ws = /^\s+/.exec(after);
    if (ws && after.length > ws[0].length) {
      return { lead: `${prefix}${label}${ws[0]}`, cmd: after.slice(ws[0].length) };
    }
  }
  return null;
}

function TaskRow(props: { todo: CairnTodo; calm?: boolean }) {
  const t = () => props.todo;
  const sign = () => signOf(t());
  const moving = () => sign().state === "turning";
  const shimmer = () => moving() && !props.calm;
  const detail = () => withLatinSpaces(liveStep(t()) || taskStanding(t()));
  const command = () => splitCommandDetail(detail());
  return (
    <View style={CARD_ROW.shape} class={CARD_ROW.fill}>
      <Button
        testID={`started-task-${t().id}`}
        accessibilityLabel={`${t().title}，${taskStanding(t())}`}
        onPress={() => openTask(t())}
        onContextMenu={(e) => openTaskMenu(t(), e)}
        style={{ ...CARD_ROW.shape, paddingLeft: 11.5, paddingRight: 11.5, gap: 7.5 }}
        class={`h-[55px] w-full flex-row items-start border-[0.5px] border-foreground/[0.06] pt-2 active:bg-foreground/[0.14] ${FILL.idle}`}
      >
        <View class="h-[19px] shrink-0 justify-center">
          <If when={hasEngineMark(t().execution?.runtime)}>
            <View testID={`task-agent-${t().execution?.runtime}`}>
              <EngineMark runtime={t().execution?.runtime} size={15} />
            </View>
          </If>
          <If when={!hasEngineMark(t().execution?.runtime)}>
            <Icon name="message" size={15} tone="muted" />
          </If>
        </View>
        <View class="min-w-0 flex-1">
          <Text class={CARD_ROW.title} style={ONE_LINE}>
            {withLatinSpaces(t().title)}
          </Text>
          <If when={shimmer()}>
            <ShimmerText testID={`task-step-${t().id}`} class={CARD_ROW.detail} style={ONE_LINE}>
              {detail()}
            </ShimmerText>
          </If>
          <If when={!shimmer()}>
            <Text testID={`task-step-${t().id}`} class={CARD_ROW.detail} style={ONE_LINE}>
              <If when={command()}>
                {(parts) => (
                  <>
                    {parts().lead}
                    <Text class="font-mono text-[12px]" style={{ fontVariant: ["tabular-nums"] }}>
                      {parts().cmd}
                    </Text>
                  </>
                )}
              </If>
              <If when={!command()}>{detail()}</If>
            </Text>
          </If>
        </View>
        <View testID={`task-state-${t().id}`} class="h-[19px] w-4 shrink-0 justify-center">
          <StateSign state={sign().state} tone={sign().tone} calm={props.calm} />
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
        {(t) => <TaskRow todo={t()} calm={calm()} />}
      </Each>
    </View>
  );
}
