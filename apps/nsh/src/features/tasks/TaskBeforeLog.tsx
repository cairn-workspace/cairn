import { Text, View } from "nsh";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { executionEngineKey } from "../../lib/brand-identity";
import { deviceName, formatRelativeAge, phaseTone } from "../../lib/format";
import { formatPreparingElapsed, preparingLabel, taskStanding, withLatinSpaces } from "../../lib/task-standing";
import { bootstrapData } from "../../store/app-store";
import { EngineMark, hasEngineMark, MachineMark } from "../../ui/icons";
import { ShimmerText } from "../../ui/loading";
import { StateSign } from "../../ui/state-sign";

export function TaskBeforeLog(props: { todo: CairnTodo }) {
  const execution = () => props.todo.execution;
  const over = () => props.todo.phase === "done" || props.todo.phase === "cancelled";
  const machine = () => over() ? undefined : bootstrapData()?.machines.find((m) => m.id === execution()?.machineId);
  const moving = () =>
    !props.todo.waitingOn &&
    !props.todo.quotaWait &&
    (phaseTone(props.todo.phase) === "running" || props.todo.phase === "queued" || props.todo.phase === "todo");
  const running = () => moving() && phaseTone(props.todo.phase) === "running";
  const status = () => {
    if (over()) return t("taskBeforeLog.noHistory");
    if (!running()) return withLatinSpaces(taskStanding(props.todo));
    const preparing = preparingLabel(execution()?.preparing);
    if (preparing) {
      const elapsed = formatPreparingElapsed(execution()?.preparing?.since);
      return elapsed ? t("taskBeforeLog.elapsed", { preparing, elapsed }) : preparing;
    }
    const since = formatRelativeAge(props.todo.lastRunAt);
    return t("taskBeforeLog.waitingFirst", { prefix: since ? t("taskBeforeLog.sincePrefix", { since }) : "" });
  };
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
      <If when={!over() && execution()?.modelId}>
        {(model) => (
          <View testID="task-before-log-model" class="flex-row items-center gap-2">
            <View class="w-4 items-center">
              <If when={hasEngineMark(executionEngineKey(execution()))}>
                <EngineMark runtime={executionEngineKey(execution())} size={15} />
              </If>
            </View>
            <Text class="font-mono text-[12px] leading-[19px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{model()}</Text>
          </View>
        )}
      </If>
      <If when={machine()}>
        {(on) => (
          <View testID="task-before-log-machine" class="flex-row items-center gap-2">
            <View class="w-4 items-center">
              <MachineMark machine={on()} size={15} />
            </View>
            <Text class="text-[13px] leading-[19px] text-muted-foreground">
              {on().online ? deviceName(on()) : t("taskBeforeLog.offlineSuffix", { name: deviceName(on()) })}
            </Text>
          </View>
        )}
      </If>
    </View>
  );
}
