import { computed, effect, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { t as tr } from "../i18n";
import { deviceName } from "../lib/format";
import { findOfflineWorkerMachine } from "../lib/machine-handoff";
import {
  bootstrapData,
  closeTaskThreadHelper,
  dismissTaskRecap,
  hostConfig,
  isTaskRecapDismissed,
  loadTaskThreadHandoffTargets,
  loadTaskThreadRecap,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  taskRecapOf,
  taskThreadOf,
} from "../store/app-store";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";
import { FILL } from "../ui/surface-tokens";
import { HelperTrace } from "./ConversationMenus";

export function ThreadRecapBanner(props: {
  todoId: string;
  running: () => boolean;
  phase: () => string | null | undefined;
  sessionStatus: () => string | null;
}) {
  const recap = () => taskRecapOf(props.todoId);
  let lastFetchKey = "";

  effect(() => {
    const host = hostConfig();
    const running = props.running();
    const phase = props.phase() ?? "";
    const status = props.sessionStatus() ?? "";
    if (!host || running) return;
    const key = `${host.url}|${props.todoId}|${phase}|${status}`;
    if (key === lastFetchKey) return;
    lastFetchKey = key;
    untracked(() => void loadTaskThreadRecap(props.todoId));
  });

  const shown = () => {
    if (props.running()) return null;
    const item = recap();
    if (!item || !item.sleeping || isTaskRecapDismissed(props.todoId)) return null;
    return item;
  };

  return (
    <If when={shown()}>
      {(item) => {
        const badgeText = () =>
          item().sessionStatus === "disposed"
            ? tr("taskRecap.evictedBadge")
            : tr("taskRecap.sleepingBadge");
        return (
          <View
            testID={`task-recap-banner-${props.todoId}`}
            style={CARD_ROW.shape}
            class="w-full gap-1 px-3 py-2.5 bg-foreground/[0.045] border-[0.5px] border-foreground/[0.07]"
          >
            <View class="flex-row items-center gap-1.5">
              <Icon name="sparkles" size={12} tone="muted" />
              <Text class="text-[12px] font-medium text-muted-foreground">
                {tr("taskRecap.title")}
              </Text>
              <Text
                testID="task-recap-badge"
                class="flex-1 min-w-0 text-[11.5px] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {`· ${badgeText()}`}
              </Text>
              <Button
                testID="task-recap-dismiss"
                accessibilityLabel={tr("taskRecap.dismissLabel")}
                onPress={() => dismissTaskRecap(props.todoId)}
                class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <Icon name="close" size={12} tone="muted" />
              </Button>
            </View>
            <Text testID="task-recap-summary" class="text-[13px] leading-[19px] text-foreground">
              {item().summary}
            </Text>
          </View>
        );
      }}
    </If>
  );
}

export function TaskThreadHelperTrace(props: { todoId: string }) {
  return (
    <HelperTrace
      view={() => taskThreadOf(props.todoId).helperView}
      onClose={() => closeTaskThreadHelper(props.todoId)}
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
