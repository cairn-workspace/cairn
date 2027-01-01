import { computed, effect, Text, untracked, View } from "nsh";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { findOfflineWorkerMachine } from "../../lib/machine-handoff";
import {
  bootstrapData,
  loadTaskThreadHandoffTargets,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  taskThreadOf,
} from "../../store/app-store";
import { DividerAction, EventDivider } from "../../ui/event-divider";

export function MachineHandoffBanner(props: { todo: () => CairnTodo | null | undefined }) {
  const todoId = () => props.todo()?.id ?? "";
  const thread = () => taskThreadOf(todoId());
  const helperOpen = computed(() => Boolean(taskThreadOf(todoId()).helperView));
  const offlineMachine = () =>
    findOfflineWorkerMachine(props.todo() ?? null, bootstrapData()?.machines ?? []);
  let lastKey = "";

  effect(() => {
    const todo = props.todo();
    const sessionId = !helperOpen() ? (todo?.oarSessionId ?? null) : null;
    const offline = offlineMachine();
    const key = `${sessionId ?? ""}|${offline?.id ?? ""}`;
    if (key === lastKey) return;
    lastKey = key;
    untracked(() => {
      if (sessionId && offline) {
        void loadTaskThreadHandoffTargets(todoId(), sessionId, offline.id);
      } else {
        resetTaskThreadHandoffState(todoId());
      }
    });
  });

  return (
    <If when={offlineMachine()}>
      {(machine) => (
        <View testID="machine-handoff-banner" class="w-full gap-1">
          <EventDivider testID="machine-handoff-divider">
            <Text
              testID="machine-handoff-title"
              class="shrink text-[13px] text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {t("machineHandoff.offlineTitle", { name: deviceName(machine()) })}
            </Text>
            <If when={thread().handoffTargets.length > 0}>
              <View testID="machine-handoff-targets" class="flex-row flex-wrap items-center gap-0.5">
                <Each of={thread().handoffTargets} key={(target) => target.machineId}>
                  {(target) => (
                    <DividerAction
                      testID={`machine-handoff-target-${target().machineId}`}
                      label={
                        thread().handoffBusyMachineId === target().machineId
                          ? t("machineHandoff.switching", { name: target().name })
                          : t("machineHandoff.switchTo", { name: target().name })
                      }
                      disabled={thread().handoffBusyMachineId !== null}
                      onPress={() => {
                        const sid = props.todo()?.oarSessionId;
                        if (sid) void runTaskThreadMachineHandoff(todoId(), sid, target());
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
          </EventDivider>
          <If when={thread().handoffTargets.length === 0}>
            <Text class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-muted-foreground">
              {thread().handoffTargetsLoading
                ? t("machineHandoff.searching")
                : t("machineHandoff.noneAvailable")}
            </Text>
          </If>
          <If when={thread().handoffError || thread().handoffTargetsError}>
            <Text
              testID="machine-handoff-error"
              class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-status-error"
            >
              {thread().handoffError || thread().handoffTargetsError}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}
