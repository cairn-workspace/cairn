import { enUS } from "../i18n/en-US";
import { zhCN } from "../i18n/zh-CN";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { taskStanding, withLatinSpaces } from "../lib/task-standing";
import { liveStep } from "../store/app-store";
import { EntityHover } from "../ui/entity-hover";
import { ExecutionMark, hasExecutionMark, Icon } from "../ui/icons";
import { ShimmerText } from "../ui/loading";
import { CARD_ROW } from "../ui/notice-card";
import { signOf, StateSign } from "../ui/state-sign";
import { HOVER_FADE } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";

export { signOf };

const ROW_WIDTH = 361;
const ONE_LINE = { numberOfLines: 1, cursor: "default" } as const;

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

function taskAgentTestId(execution: CairnTodo["execution"]): string {
  const runtime = execution?.runtime ?? "";
  const provider = execution?.provider ?? "";
  return `task-agent-${runtime === "acp" && provider ? provider.replace(/[^a-zA-Z0-9_-]/g, "-") : runtime}`;
}

function TaskRow(props: { todo: CairnTodo }) {
  const t = () => props.todo;
  const sign = () => signOf(t());
  const moving = () => sign().state === "turning";
  const detail = () => withLatinSpaces(liveStep(t()) || taskStanding(t()));
  const command = () => splitCommandDetail(detail());
  return (
    <EntityHover entity={{ kind: "todo", id: t().id, label: t().title }} class="w-full">
      <View style={CARD_ROW.shape} class={CARD_ROW.fill}>
        <Button
          testID={`started-task-${t().id}`}
          accessibilityLabel={`${t().title}，${taskStanding(t())}`}
          onPress={() => openTask(t())}
          onContextMenu={(e) => openTaskMenu(t(), e)}
          style={{ ...CARD_ROW.shape, paddingLeft: 11.5, paddingRight: 11.5, gap: 7.5, cursor: "default" }}
          class={`h-[55px] w-full flex-row items-start border-[0.5px] border-foreground/[0.06] pt-2 active:bg-foreground/[0.14] ${HOVER_FADE} hover:bg-foreground/[0.085]`}
        >
          <View class="h-[19px] shrink-0 justify-center">
            <If when={hasExecutionMark(t().execution)}>
              <View testID={taskAgentTestId(t().execution)}>
                <ExecutionMark execution={t().execution} size={15} />
              </View>
            </If>
            <If when={!hasExecutionMark(t().execution)}>
              <Icon name="message" size={15} tone="muted" />
            </If>
          </View>
          <View class="min-w-0 flex-1">
            <Text class={CARD_ROW.title} style={ONE_LINE}>
              {withLatinSpaces(t().title)}
            </Text>
            <If when={moving()}>
              <ShimmerText testID={`task-step-${t().id}`} class={CARD_ROW.detail} style={ONE_LINE}>
                {detail()}
              </ShimmerText>
            </If>
            <If when={!moving()}>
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
            <StateSign state={sign().state} tone={sign().tone} />
          </View>
        </Button>
      </View>
    </EntityHover>
  );
}

export function TaskGroup(props: { tasks: CairnTodo[] }) {
  return (
    <View testID="task-group" class="max-w-full gap-1.5" style={{ width: ROW_WIDTH }}>
      <Each of={props.tasks} key={(t) => t.id}>
        {(t) => <TaskRow todo={t()} />}
      </Each>
    </View>
  );
}
