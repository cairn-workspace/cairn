import { computed } from "nsh";
import { resolveAccountSwitchNotice } from "../../lib/account-switch-notice";
import { resolveTaskAccountState } from "../../lib/task-account";
import { automaticSwitching } from "../../store/account-switching";
import {
  activeAccountSwitches,
  activeRightTabObj,
  activeView,
  bootstrapData,
  currentOarSession,
  currentTodo,
  oarRecords,
  rightOpen,
  serverAccountHost,
  taskThreadOf,
} from "../../store/app-store";
import { NoticePill } from "../../ui/notice-pill";

export function AccountSwitchNotice() {
  const notice = computed(() => {
    const machines = bootstrapData()?.machines ?? [];
    const serverHost = serverAccountHost();
    const tab = rightOpen() ? activeRightTabObj() : null;
    let focusedState = null;

    if (tab?.kind === "task-thread" && tab.todoId) {
      const todo = bootstrapData()?.todos.find((item) => item.id === tab.todoId) ?? null;
      const thread = taskThreadOf(tab.todoId);
      focusedState = resolveTaskAccountState({
        session: thread.session,
        todo,
        machines,
        serverHost,
        records: thread.records,
      });
    } else if (activeView().kind === "worker") {
      focusedState = resolveTaskAccountState({
        session: currentOarSession(),
        todo: currentTodo(),
        machines,
        serverHost,
        records: oarRecords(),
      });
    }

    return resolveAccountSwitchNotice({
      focusedState,
      automaticSwitchingEnabled: automaticSwitching(),
      activeSwitches: activeAccountSwitches(),
      machines,
      serverHost,
    });
  });

  return (
    <If when={notice().visible}>
      <NoticePill
        testID="account-switch-notice"
        tone="info"
        loading
        message={notice().message}
      />
    </If>
  );
}
