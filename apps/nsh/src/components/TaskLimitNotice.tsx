import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { t } from "../i18n";
import { quotaResumeArmed, quotaResumeTime } from "../lib/task-standing";
import { providerName } from "../lib/format";
import { accountDisplayName, type TaskAccountState } from "../lib/task-account";
import {
  quotaResumeBusyTodoId,
  selectView,
  switchingSessionAccount,
  switchTaskSessionAccount,
  toggleTodoQuotaResume,
} from "../store/app-store";
import { NoticeCard } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { modelPickerOpen } from "./ConversationComposer";
import { triggerTaskAccountLogin } from "./TaskAccountControls";

const limitedAccount = (state: TaskAccountState) => (state.accounts.length > 1 ? state.currentAccountLabel : state.vendorLabel);

function LineAction(props: { testID: string; label: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Button testID={props.testID} disabled={props.disabled} onPress={props.onPress} class={`h-6 shrink-0 justify-center rounded-[7px] px-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}>
      <Text class={`text-[13px] font-medium ${props.disabled ? "text-muted-foreground" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

export function limitSignIn(state: TaskAccountState) {
  if (!state.rateLimited || state.status !== "no-other-account" || !state.canSignIn) return null;
  return {
    text: t("taskLimit.quota", { label: limitedAccount(state) }),
    label: t("taskAccount.signInNew"),
    onPress: () => triggerTaskAccountLogin(state),
  };
}

export function TaskLimitNotice(props: {
  todo: () => CairnTodo | null | undefined;
  state: () => TaskAccountState;
}) {
  const st = () => props.state();
  const waiting = () => {
    const todo = props.todo();
    return todo?.quotaWait && todo.phase !== "done" && todo.phase !== "cancelled" ? todo : null;
  };
  const atLimit = () => st().status !== "unsupported" && st().rateLimited;
  const armed = () => quotaResumeArmed(waiting());
  const nothingToDecide = () => st().switching || (armed() && st().status !== "switchable");
  const pickModel = () => {
    const todo = props.todo();
    if (!todo) return;
    selectView({ kind: "worker", todoId: todo.id, projectId: todo.projectId ?? null });
    modelPickerOpen.set(true);
  };
  const updating = () => waiting() !== null && quotaResumeBusyTodoId() === waiting()?.id;

  const title = () => {
    const label = limitedAccount(st()) || providerName(waiting()?.quotaWait?.providerId ?? "");
    const limit = t(waiting()?.quotaWait?.kind === "capacity" ? "taskLimit.capacity" : "taskLimit.quota", { label });
    if (st().switching) return t("taskLimit.switching", { limit });
    if (!waiting()) return t("taskLimit.paused", { limit });
    const time = quotaResumeTime(waiting());
    if (armed()) return time ? t("taskLimit.resumesAt", { limit, time }) : t("taskLimit.resumes", { limit });
    return time ? t("taskLimit.resetsAt", { limit, time }) : t("taskLimit.paused", { limit });
  };

  return (
    <>
    <If when={(waiting() !== null || atLimit()) && nothingToDecide()}>
      <View testID="task-limit-line" class="w-full flex-row flex-wrap items-center">
        <Text testID="task-limit-line-title" class="shrink pr-1 text-[13px] text-muted-foreground">
          {title()}
        </Text>
        <If when={!st().switching}>
          <LineAction testID="task-account-limit-model" label={t("taskAccount.swapModel")} onPress={pickModel} />
          <LineAction
            testID="task-quota-resume-cancel"
            label={t("quotaResume.cancelLine")}
            disabled={updating()}
            onPress={() => void toggleTodoQuotaResume(waiting()!.id, false)}
          />
        </If>
      </View>
    </If>
    <If when={(waiting() !== null || atLimit()) && !nothingToDecide()}>
      <NoticeCard
        testID="task-account-limit-notice"
        titleTestID="task-account-limit-title"
        tone="waiting"
        title={title()}
      >
        <If when={st().status === "switchable"}>
          <Each of={st().otherAccounts} key={(account) => account.id}>
            {(account, index) => {
              const label = () => accountDisplayName(account());
              return (
                <MacButton
                  testID={`task-account-limit-switch-${account().id}`}
                  variant={index() === 0 ? "primary" : "default"}
                  label={switchingSessionAccount() === account().id ? t("taskAccount.switching") : t("taskAccount.switchTo", { label: label() })}
                  disabled={switchingSessionAccount() !== null}
                  onPress={() => {
                    const sessionId = st().sessionId;
                    if (sessionId) void switchTaskSessionAccount(sessionId, account().id, label());
                  }}
                />
              );
            }}
          </Each>
        </If>
        <If when={waiting() !== null && !armed()}>
          <MacButton
            testID="task-quota-resume-enable"
            variant={st().status === "switchable" ? "default" : "primary"}
            label={t("quotaResume.enableButton")}
            busy={updating()}
            onPress={() => void toggleTodoQuotaResume(waiting()!.id, true)}
          />
        </If>
        <If when={st().status === "no-other-account" && st().canSignIn}>
          <MacButton
            testID="task-account-limit-login"
            variant={waiting() === null ? "primary" : "default"}
            label={t("taskAccount.signInNew")}
            onPress={() => triggerTaskAccountLogin(st())}
          />
        </If>
        <MacButton testID="task-account-limit-model" label={t("taskAccount.swapModel")} onPress={pickModel} />
        <If when={armed()}>
          <MacButton
            testID="task-quota-resume-cancel"
            label={t("quotaResume.cancelButton")}
            busy={updating()}
            onPress={() => void toggleTodoQuotaResume(waiting()!.id, false)}
          />
        </If>
      </NoticeCard>
    </If>
    </>
  );
}
