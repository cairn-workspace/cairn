import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { phaseTone } from "../lib/format";
import { mergeState, taskStanding, withLatinSpaces } from "../lib/task-standing";
import { taskSteps } from "../store/app-store";
import { EngineMark, hasEngineMark, Icon } from "../ui/icons";
import { DashedRing, ShimmerText } from "../ui/loading";
import { FILL } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";

const ROW_WIDTH = 361;
const ROW_SHAPE = { borderRadius: 13, borderCurve: "continuous" } as const;
const DETAIL = "text-[13px] leading-[19px] text-muted-foreground";
const ONE_LINE = { numberOfLines: 1 } as const;

function liveStep(todo: CairnTodo): string {
  return phaseTone(todo.phase) === "running" && !todo.waitingOn && !todo.quotaWait ? (taskSteps()[todo.oarSessionId ?? ""] ?? "") : "";
}

type Sign = { icon: string; tone: "muted" | "waiting" | "error" } | { ring: "turning" | "still" };

function signOf(todo: CairnTodo): Sign {
  const tone = phaseTone(todo.phase);
  if (todo.waitingOn || todo.quotaWait || mergeState(todo) === "queued") return { ring: "still" };
  if (tone === "running" || mergeState(todo) === "shipping") return { ring: "turning" };
  if (tone === "waiting") return { icon: "help", tone };
  if (tone === "error") return { icon: "x-circle", tone };
  if (todo.phase === "todo" || todo.phase === "queued") return { ring: "still" };
  return { icon: todo.phase === "done" ? "check-circle" : "minus-circle", tone: "muted" };
}

function TaskSign(props: { todo: CairnTodo }) {
  const sign = () => signOf(props.todo);
  const ring = () => {
    const s = sign();
    return "ring" in s ? s.ring : null;
  };
  const mark = () => {
    const s = sign();
    return "icon" in s ? s : null;
  };
  return (
    <View testID={`task-state-${props.todo.id}`} class="h-[19px] w-4 shrink-0 justify-center">
      <If when={ring()}>{(state) => <DashedRing testID={`task-ring-${state()}`} turning={state() === "turning"} />}</If>
      <If when={mark()}>
        {(m) => (
          <View testID={`task-${m().icon}`}>
            <Icon name={m().icon} size={16} tone={m().tone} />
          </View>
        )}
      </If>
    </View>
  );
}

function TaskRow(props: { todo: CairnTodo }) {
  const t = () => props.todo;
  const step = () => liveStep(t());
  return (
    <View style={ROW_SHAPE} class="bg-foreground/[0.055]">
      <Button
        testID={`started-task-${t().id}`}
        accessibilityLabel={`${t().title}，${taskStanding(t())}`}
        onPress={() => openTask(t())}
        onContextMenu={(e) => openTaskMenu(t(), e)}
        style={{ ...ROW_SHAPE, paddingLeft: 11.5, paddingRight: 11.5, gap: 7.5 }}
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
          <Text class="text-[13px] font-medium leading-[19px] text-foreground" style={ONE_LINE}>
            {withLatinSpaces(t().title)}
          </Text>
          <If when={step()}>
            {(now) => (
              <ShimmerText testID={`task-step-${t().id}`} class={DETAIL} style={ONE_LINE}>
                {withLatinSpaces(now())}
              </ShimmerText>
            )}
          </If>
          <If when={!step()}>
            <Text testID={`task-step-${t().id}`} class={DETAIL} style={ONE_LINE}>
              {withLatinSpaces(taskStanding(t()))}
            </Text>
          </If>
        </View>
        <TaskSign todo={t()} />
      </Button>
    </View>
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
