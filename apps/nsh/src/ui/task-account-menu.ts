import { AlertDialog } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import type { CairnTodo } from "../api/types";
import { accountDisplayName, accountLoginModeFor, type TaskAccountState } from "../lib/task-account";
import { beginAccountLogin, switchTaskSessionAccount, taskAccountOf } from "../store/app-store";

export function signInForTask(state: TaskAccountState) {
  if (!state.hostId || !state.vendor) return;
  const target = { hostId: state.hostId, hostName: state.hostName, vendor: state.vendor, window: "main" as const };
  const mode = accountLoginModeFor(state.vendor, state.slot);
  if (mode === "replace") {
    const held = state.slot?.accounts?.[0];
    void AlertDialog.show({
      title: `替换 ${state.vendorLabel} 账号？`,
      description: `${state.hostName} 只能登录一个 ${state.vendorLabel} 账号，${held?.identity ?? held?.label ?? "现在的账号"} 会先退出。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "replace", label: "替换", role: "destructive" },
      ],
    }).then((answer) => {
      if (answer.action === "replace") void beginAccountLogin({ ...target, mode: "replace" });
    });
    return;
  }
  void beginAccountLogin(mode ? { ...target, mode } : target);
}

export function taskAccountItem(todo: CairnTodo): MenuItem | null {
  const state = taskAccountOf(todo);
  if (state.status === "unsupported") return null;
  const offline = state.status === "offline";
  return {
    label: "账号",
    symbol: "person.crop.circle",
    submenu: [
      ...state.accounts.map((account) => {
        const label = accountDisplayName(account);
        const current = account.id === state.currentAccountId;
        return {
          label,
          checked: current,
          disabled: offline && !current,
          onSelect: () => {
            if (!current && state.sessionId) void switchTaskSessionAccount(state.sessionId, account.id, label);
          },
        };
      }),
      offline ? { label: `${state.hostName} 离线，暂时不能切换`, disabled: true } : null,
      state.canSignIn ? { type: "separator" as const } : null,
      state.canSignIn ? { label: `在 ${state.hostName} 上登录账号…`, onSelect: () => signInForTask(state) } : null,
    ],
  };
}
