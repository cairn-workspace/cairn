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
import { DividerAction, EventDivider } from "../ui/event-divider";
import { StatusDot } from "../ui/primitives";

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
        <View testID="machine-handoff-banner" class="w-full gap-1 py-1">
          <EventDivider testID="machine-handoff-divider">
            <StatusDot tone="waiting" size={6} />
            <Text
              testID="machine-handoff-title"
              class="shrink text-[13.5px] text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              原执行机「{deviceName(machine())}」已离线
            </Text>
            <If when={handoffTargets().length > 0}>
              <View testID="machine-handoff-targets" class="flex-row flex-wrap items-center gap-0.5">
                <Each of={handoffTargets()} key={(target) => target.machineId}>
                  {(target) => (
                    <DividerAction
                      testID={`machine-handoff-target-${target().machineId}`}
                      label={
                        handoffBusyMachineId() === target().machineId
                          ? `正在换到 ${target().name}…`
                          : `换到 ${target().name} 继续`
                      }
                      disabled={handoffBusyMachineId() !== null}
                      onPress={() => {
                        const sid = currentTodo()?.oarSessionId;
                        if (sid) void runMachineHandoff(sid, target());
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
          </EventDivider>
          <If when={handoffTargets().length === 0}>
            <Text class="self-center max-w-[560px] text-center text-[12px] leading-[18px] text-muted-foreground">
              {handoffTargetsLoading()
                ? "正在查找可用的在线执行机…"
                : "暂无其他可用的在线执行机"}
            </Text>
          </If>
          <If when={handoffError() || handoffTargetsError()}>
            <Text
              testID="machine-handoff-error"
              class="self-center max-w-[560px] text-center text-[12px] leading-[18px] text-status-error"
            >
              {handoffError() || handoffTargetsError()}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}
