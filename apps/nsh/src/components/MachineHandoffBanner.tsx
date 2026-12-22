import { effect, Text, View } from "nsh";
import { deviceName } from "../lib/format";
import { findOfflineWorkerMachine } from "../lib/machine-handoff";
import {
  activeView,
  bootstrapData,
  currentTodo,
  handoffBusyMachineId,
  handoffError,
  handoffTargets,
  handoffTargetsError,
  handoffTargetsLoading,
  helperView,
  loadHandoffTargets,
  resetHandoffState,
  runMachineHandoff,
} from "../store/app-store";
import { MacButton } from "../ui/primitives";

export function MachineHandoffBanner() {
  const offlineMachine = () =>
    findOfflineWorkerMachine(currentTodo(), bootstrapData()?.machines ?? []);

  effect(() => {
    const todo = currentTodo();
    const sessionId =
      activeView().kind === "worker" && !helperView() ? (todo?.oarSessionId ?? null) : null;
    const offline = offlineMachine();
    if (sessionId && offline) {
      void loadHandoffTargets(sessionId, offline.id);
    } else {
      resetHandoffState();
    }
  });

  return (
    <If when={offlineMachine()}>
      {(machine) => (
        <View
          testID="machine-handoff-banner"
          class="rounded-xl border border-status-waiting/35 bg-status-waiting-soft p-3.5 gap-2.5"
        >
          <View class="gap-0.5">
            <Text
              testID="machine-handoff-title"
              class="text-[13.5px] font-semibold text-status-waiting"
            >
              原执行机「{deviceName(machine())}」已离线
            </Text>
            <Text class="text-[12.5px] text-muted-foreground">
              {handoffTargetsLoading() && handoffTargets().length === 0
                ? "正在查找可用的在线执行机…"
                : handoffTargets().length > 0
                  ? "选择一台在线执行机，点一下继续当前任务"
                  : "暂无其他可用的在线执行机"}
            </Text>
          </View>
          <If when={handoffTargets().length > 0}>
            <View testID="machine-handoff-targets" class="flex-row flex-wrap items-center gap-2">
              <Each of={handoffTargets()} key={(target) => target.machineId}>
                {(target) => (
                  <MacButton
                    testID={`machine-handoff-target-${target().machineId}`}
                    label={
                      handoffBusyMachineId() === target().machineId
                        ? `正在换到 ${target().name}…`
                        : `换到 ${target().name} 继续`
                    }
                    variant={handoffTargets().length === 1 ? "primary" : "default"}
                    disabled={handoffBusyMachineId() !== null}
                    busy={handoffBusyMachineId() === target().machineId}
                    onPress={() => {
                      const sid = currentTodo()?.oarSessionId;
                      if (sid) void runMachineHandoff(sid, target());
                    }}
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={handoffError() || handoffTargetsError()}>
            <Text testID="machine-handoff-error" class="text-[12.5px] text-status-error">
              {handoffError() || handoffTargetsError()}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}
