import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { phaseLabel, phaseTone } from "../lib/format";
import { taskSteps } from "../store/app-store";
import { EngineMark, hasEngineMark, Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { StatusDot } from "../ui/primitives";
import { FILL, NOTICE_CARD_STYLE } from "../ui/surface-tokens";
import { openTask, openTaskMenu } from "../ui/task-menu";

function detailOf(todo: CairnTodo): string {
  const step = phaseTone(todo.phase) === "running" ? taskSteps()[todo.oarSessionId ?? ""] : undefined;
  if (step) return step;
  return [todo.seqNum == null ? "" : `#${todo.seqNum}`, todo.hasChanges ? "有改动" : ""].filter(Boolean).join(" · ");
}

function TaskState(props: { todo: CairnTodo }) {
  const tone = () => phaseTone(props.todo.phase);
  const finished = () => props.todo.phase === "done";
  return (
    <View testID={`task-state-${props.todo.id}`} class="shrink-0 flex-row items-center gap-1.5">
      <If when={tone() === "running"}>
        <Spinner size={14} />
      </If>
      <If when={tone() !== "running"}>
        <Text
          class={`text-[12.5px] ${
            tone() === "waiting" ? "text-status-waiting" : tone() === "error" ? "text-status-error" : "text-muted-foreground"
          }`}
        >
          {phaseLabel(props.todo.phase)}
        </Text>
        <If when={finished()}>
          <Icon name="check" size={16} tone="muted" />
        </If>
      </If>
    </View>
  );
}

function TaskRow(props: { todo: CairnTodo; first: boolean }) {
  const t = () => props.todo;
  const detail = () => detailOf(t());
  return (
    <View>
      <If when={!props.first}>
        <View class="ml-[42px] h-px bg-hairline" />
      </If>
      <Button
        testID={`started-task-${t().id}`}
        accessibilityLabel={`${t().title}，${phaseLabel(t().phase)}`}
        onPress={() => openTask(t())}
        onContextMenu={(e) => openTaskMenu(t(), e)}
        class={`min-h-[52px] flex-row items-center gap-3 px-3.5 py-2 ${FILL.idle}`}
      >
        <View class="w-4 shrink-0 items-center">
          <If when={hasEngineMark(t().execution?.runtime)}>
            <EngineMark runtime={t().execution?.runtime} size={16} />
          </If>
          <If when={!hasEngineMark(t().execution?.runtime)}>
            <StatusDot tone={phaseTone(t().phase)} size={7} />
          </If>
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-[14px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {t().title}
          </Text>
          <If when={detail()}>
            <Text testID={`task-step-${t().id}`} class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {detail()}
            </Text>
          </If>
        </View>
        <TaskState todo={t()} />
      </Button>
    </View>
  );
}

export function TaskGroup(props: { tasks: CairnTodo[] }) {
  return (
    <View
      testID="task-group"
      style={NOTICE_CARD_STYLE}
      class="w-full max-w-[640px] overflow-hidden border-[0.5px] border-hairline bg-card"
    >
      <Each of={props.tasks} key={(t) => t.id}>
        {(t, idx) => <TaskRow todo={t()} first={idx() === 0} />}
      </Each>
    </View>
  );
}
