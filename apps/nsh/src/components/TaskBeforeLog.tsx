import { Text, View } from "nsh";
import type { CairnTodo } from "../api/types";
import { deviceName, phaseTone } from "../lib/format";
import { taskStanding, withLatinSpaces } from "../lib/task-standing";
import { bootstrapData } from "../store/app-store";
import { EngineMark, hasEngineMark } from "../ui/icons";
import { ShimmerText } from "../ui/loading";
import { StateSign } from "../ui/state-sign";

export function TaskBeforeLog(props: { todo: CairnTodo }) {
  const execution = () => props.todo.execution;
  const machine = () => bootstrapData()?.machines.find((m) => m.id === execution()?.machineId);
  const moving = () =>
    !props.todo.waitingOn &&
    !props.todo.quotaWait &&
    (phaseTone(props.todo.phase) === "running" || props.todo.phase === "queued" || props.todo.phase === "todo");
  const over = () => props.todo.phase === "done" || props.todo.phase === "cancelled";
  const status = () => (over() ? "这个任务没有留下对话记录" : withLatinSpaces(taskStanding(props.todo)));
  const facts = () => [execution()?.modelId, machine() && `在 ${deviceName(machine()!)} 上`].filter(Boolean).join(" · ");
  return (
    <View testID="task-before-log-state" class="gap-1">
      <View class="flex-row items-center gap-2">
        <If when={!over()}>
          <StateSign state={moving() ? "turning" : "still"} tone="muted" />
        </If>
        <If when={moving()}>
          <ShimmerText class="text-[14px] leading-[20px] text-muted-foreground">{status()}</ShimmerText>
        </If>
        <If when={!moving()}>
          <Text class="text-[14px] leading-[20px] text-muted-foreground">{status()}</Text>
        </If>
      </View>
      <If when={!over() && facts()}>
        <View class="flex-row items-center gap-2">
          <View class="w-4 items-center">
            <If when={hasEngineMark(execution()?.runtime)}>
              <EngineMark runtime={execution()?.runtime} size={15} />
            </If>
          </View>
          <Text class="text-[13px] leading-[19px] text-muted-foreground">{facts()}</Text>
        </View>
      </If>
    </View>
  );
}
