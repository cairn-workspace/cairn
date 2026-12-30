import { computed, effect, Text, untracked, View, type ViewRef } from "nsh";
import type { CairnTodo } from "../../api/types";
import { t as tr } from "../../i18n";
import { deviceName } from "../../lib/format";
import { findOfflineWorkerMachine } from "../../lib/machine-handoff";
import {
  bootstrapData,
  closeTaskThreadHelper,
  loadTaskThreadHandoffTargets,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  taskThreadOf,
} from "../../store/app-store";
import { DividerAction, EventDivider } from "../../ui/event-divider";
import { HelperTrace } from "../conversation/ConversationMenus";

export function TaskThreadHelperTrace(props: {
  todoId: string;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
}) {
  return (
    <HelperTrace
      view={() => taskThreadOf(props.todoId).helperView}
      onClose={() => closeTaskThreadHelper(props.todoId)}
      onAssistantView={props.onAssistantView}
    />
  );
}

export function TaskThreadHandoffBanner(props: { todoId: string; todo: () => CairnTodo | undefined }) {
  const thread = () => taskThreadOf(props.todoId);
  const helperOpen = computed(() => Boolean(taskThreadOf(props.todoId).helperView));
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
        void loadTaskThreadHandoffTargets(props.todoId, sessionId, offline.id);
      } else {
        resetTaskThreadHandoffState(props.todoId);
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
              {tr("taskThread.offlineTitle", { name: deviceName(machine()) })}
            </Text>
            <If when={thread().handoffTargets.length > 0}>
              <View testID="machine-handoff-targets" class="flex-row flex-wrap items-center gap-0.5">
                <Each of={thread().handoffTargets} key={(target) => target.machineId}>
                  {(target) => (
                    <DividerAction
                      testID={`machine-handoff-target-${target().machineId}`}
                      label={
                        thread().handoffBusyMachineId === target().machineId
                          ? tr("taskThread.switchingTo", { name: target().name })
                          : tr("taskThread.switchTo", { name: target().name })
                      }
                      disabled={thread().handoffBusyMachineId !== null}
                      onPress={() => {
                        const sid = props.todo()?.oarSessionId;
                        if (sid) void runTaskThreadMachineHandoff(props.todoId, sid, target());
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
                ? tr("taskThread.searchingTargets")
                : tr("taskThread.noTargets")}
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
