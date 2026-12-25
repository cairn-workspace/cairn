import { computed, effect, Text, untracked, View } from "nsh";
import type { CairnTodo } from "../api/types";
import { t as tr } from "../i18n";
import { deviceName } from "../lib/format";
import { findOfflineWorkerMachine } from "../lib/machine-handoff";
import { quotaResumeArmed, quotaResumeTime } from "../lib/task-standing";
import {
  bootstrapData,
  closeTaskThreadHelper,
  hostConfig,
  loadTaskThreadHandoffTargets,
  loadTaskThreadRecap,
  quotaResumeBusyTodoId,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  taskRecapOf,
  taskThreadOf,
  toggleTodoQuotaResume,
} from "../store/app-store";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { NoticeCard } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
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
    if (!item || !item.sleeping) return null;
    return item;
  };

  return (
    <If when={shown()}>
      {(item) => (
        <View
          testID={`task-recap-banner-${props.todoId}`}
          class="w-full max-w-[540px] gap-1 pt-1"
        >
          <Text
            testID="task-recap-badge"
            class="text-[12px] font-medium text-muted-foreground/75"
            style={{ numberOfLines: 1 }}
          >
            {tr("taskRecap.title")}
          </Text>
          <Text
            testID="task-recap-summary"
            class="text-[12px] leading-[18px] text-muted-foreground/85"
          >
            {item().summary}
          </Text>
        </View>
      )}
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

export function TaskQuotaResumeNotice(props: { todo: () => CairnTodo | null | undefined }) {
  const activeTodo = () => {
    const item = props.todo();
    if (!item?.quotaWait || item.phase === "done" || item.phase === "cancelled") return undefined;
    return item;
  };
  const armed = () => quotaResumeArmed(activeTodo());
  const timeText = () => quotaResumeTime(activeTodo());
  const busy = () => {
    const item = activeTodo();
    return Boolean(item && quotaResumeBusyTodoId() === item.id);
  };
  const titleText = () => {
    const wait = activeTodo()?.quotaWait;
    if (!wait) return "";
    const time = timeText();
    const model = wait.modelId ? ` · ${wait.modelId}` : "";
    if (wait.kind === "quota") {
      if (armed()) {
        return time
          ? tr("quotaResume.quotaArmedTitle", { time, model })
          : tr("quotaResume.quotaArmedTitleNoTime", { model });
      }
      return time
        ? tr("quotaResume.quotaDisarmedTitle", { time, model })
        : tr("quotaResume.quotaDisarmedTitleNoTime", { model });
    }
    if (armed()) {
      return time
        ? tr("quotaResume.capacityArmedTitle", { time, model })
        : tr("quotaResume.capacityArmedTitleNoTime", { model });
    }
    return time
      ? tr("quotaResume.capacityDisarmedTitle", { time, model })
      : tr("quotaResume.capacityDisarmedTitleNoTime", { model });
  };
  const detailText = () =>
    armed() ? tr("quotaResume.armedDetail") : tr("quotaResume.disarmedDetail");

  return (
    <If when={activeTodo()}>
      {(item) => (
        <NoticeCard
          testID="task-quota-resume-notice"
          titleTestID="task-quota-resume-title"
          tone="waiting"
          title={titleText()}
          detail={detailText()}
        >
          <If when={armed()}>
            <MacButton
              testID="task-quota-resume-cancel"
              label={busy() ? tr("quotaResume.updating") : tr("quotaResume.cancelButton")}
              disabled={busy()}
              onPress={() => void toggleTodoQuotaResume(item().id, false)}
            />
          </If>
          <If when={!armed()}>
            <MacButton
              testID="task-quota-resume-enable"
              variant="primary"
              label={busy() ? tr("quotaResume.updating") : tr("quotaResume.enableButton")}
              disabled={busy()}
              onPress={() => void toggleTodoQuotaResume(item().id, true)}
            />
          </If>
        </NoticeCard>
      )}
    </If>
  );
}
