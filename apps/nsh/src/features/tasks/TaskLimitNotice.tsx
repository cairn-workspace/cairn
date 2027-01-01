import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { providerName } from "../../lib/format";
import { accountRemainingSummary } from "../../lib/model-quota";
import { accountDisplayName, canSignInAnotherAccount, type TaskAccountState } from "../../lib/task-account";
import { quotaResumeArmed, quotaResumeTime } from "../../lib/task-standing";
import { automaticSwitching } from "../../store/account-switching";
import {
  quotaResumeBusyTodoId,
  selectView,
  switchingSessionAccount,
  switchTaskSessionAccount,
  toggleTodoQuotaResume,
} from "../../store/app-store";
import { Icon, SourceMark } from "../../ui/icons";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Spinner } from "../../ui/loading";
import { MenuButton } from "../../ui/menu-button";
import { FILL } from "../../ui/surface-tokens";
import { ModelPickerPopover } from "../conversation/ConversationComposer";
import { triggerTaskAccountLogin } from "./TaskAccountControls";

const limitedAccount = (state: TaskAccountState) =>
  state.singleModelLimited && state.modelLabel
    ? state.modelLabel
    : state.accounts.length > 1
      ? state.currentAccountLabel
      : state.vendorLabel;

function LineAction(props: { testID: string; label: string; busy?: boolean; disabled?: boolean; onPress: () => void }) {
  const off = () => Boolean(props.disabled || props.busy);
  return (
    <Button
      testID={props.testID}
      disabled={off()}
      onPress={props.onPress}
      class={`h-6 shrink-0 flex-row items-center justify-center gap-1.5 rounded-[7px] px-2 ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <If when={props.busy}>
        <Spinner size={10} />
      </If>
      <Text class={`text-[12px] font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>
        {props.label}
      </Text>
    </Button>
  );
}

export function limitSignIn(state: TaskAccountState) {
  if (!state.rateLimited || state.status !== "no-other-account" || !canSignInAnotherAccount(state)) return null;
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
  const pickerOpen = signal(false);
  const resumeAction = useFallibleAction<"enable" | "cancel">({ resetOn: () => props.todo()?.id });
  const st = () => props.state();
  const waiting = () => {
    const todo = props.todo();
    if (!todo?.quotaWait || todo.phase === "done" || todo.phase === "cancelled") return null;
    const status = st().sessionStatus;
    if ((status === "active" || status === "opening" || status === "warm_idle") && !st().rateLimited && !st().switching) {
      return null;
    }
    return todo;
  };
  const atLimit = () => st().status !== "unsupported" && st().rateLimited;
  const armed = () => quotaResumeArmed(waiting());
  const spares = () => st().eligibleSpares;
  const switchStoppedReason = () => {
    const latest = st().latestActiveSwitch;
    if ((latest?.state === "blocked" || latest?.state === "aborted") && latest.reason && latest.reason !== "no-account") {
      return latest.reason;
    }
    if (automaticSwitching() === false) return "setting-disabled";
    return null;
  };
  const isSwitching = () =>
    st().switching ||
    (automaticSwitching() === true &&
      st().online &&
      spares().length > 0 &&
      st().sessionStatus !== "rate_limited" &&
      switchStoppedReason() === null &&
      st().rateLimited);
  const unavailableReasonText = () => {
    if (isSwitching() || spares().length > 0 || st().otherAccounts.length === 0) return null;
    switch (st().unavailableReason) {
      case "all-cooling-down":
        return t("taskLimit.reason.allCoolingDown");
      case "all-paused":
        return t("taskLimit.reason.allPaused");
      case "all-paused-or-cooling":
        return t("taskLimit.reason.allPausedOrCooling");
      case "all-unavailable":
        return t("taskLimit.reason.allUnavailable");
      case "offline":
        return t("taskLimit.reason.offline");
      default:
        return null;
    }
  };
  const stoppedReasonText = () => {
    if (isSwitching() || spares().length === 0) return null;
    switch (switchStoppedReason()) {
      case "setting-disabled":
        return t("taskLimit.reason.settingDisabled");
      case "non-subscription":
        return t("taskLimit.reason.nonSubscription");
      case "history-cannot-move":
        return t("taskLimit.reason.historyCannotMove");
      case "owner-changed-selection":
        return t("taskLimit.reason.ownerChangedSelection");
      default:
        return null;
    }
  };
  const updating = () =>
    resumeAction.pending() || (waiting() !== null && quotaResumeBusyTodoId() === waiting()?.id);

  const runToggleResume = (enable: boolean) => {
    const target = waiting();
    if (!target || updating()) return;
    void resumeAction.run(
      async () => {
        const ok = await toggleTodoQuotaResume(target.id, enable);
        return ok ? { ok: true } : { ok: false, error: t("quotaResume.failed", { message: "" }).replace(/[：:]\s*$/, "") };
      },
      { key: enable ? "enable" : "cancel", fallbackError: t("quotaResume.failed", { message: "" }).replace(/[：:]\s*$/, "") },
    );
  };

  const title = () => {
    const label = limitedAccount(st()) || providerName(waiting()?.quotaWait?.providerId ?? "");
    const limit = t(waiting()?.quotaWait?.kind === "capacity" ? "taskLimit.capacity" : "taskLimit.quota", { label });
    if (isSwitching()) return t("taskLimit.switching", { limit });
    const reason = unavailableReasonText() ?? stoppedReasonText();
    const withReason = (text: string) => (reason ? t("taskLimit.withReason", { limit: text, reason }) : text);
    if (!waiting()) return withReason(t("taskLimit.paused", { limit }));
    const time = quotaResumeTime(waiting());
    if (armed()) return withReason(time ? t("taskLimit.resumesAt", { limit, time }) : t("taskLimit.resumes", { limit }));
    return withReason(time ? t("taskLimit.resetsAt", { limit, time }) : t("taskLimit.paused", { limit }));
  };

  const switchOne = (accountId: string, label: string) => {
    const sessionId = st().sessionId;
    if (sessionId) void switchTaskSessionAccount(sessionId, accountId, label);
  };

  const spareMenuItems = () =>
    spares().map((account) => {
      const name = accountDisplayName(account);
      const rem = accountRemainingSummary(account);
      return {
        label: rem ? `${name} · ${rem}` : name,
        onSelect: () => switchOne(account.id, name),
      };
    });

  const nothingToDecide = () => isSwitching() || (armed() && spares().length === 0);

  return (
    <If when={waiting() !== null || atLimit()}>
      <View class="w-full gap-1">
      <View
        testID={nothingToDecide() ? "task-limit-line" : "task-account-limit-notice"}
        class="w-full flex-row items-center gap-2 rounded-[10px] border border-foreground/[0.08] bg-foreground/[0.04] px-3 py-1.5"
      >
        <If
          when={st().vendor || waiting()?.quotaWait?.providerId}
          else={<Icon name="info" size={15} tone="muted" />}
        >
          {(provider) => <SourceMark provider={provider()} size={15} />}
        </If>
        <Text
          testID="task-account-limit-title"
          class="min-w-0 flex-1 text-[13px] text-foreground"
          style={{ numberOfLines: 1 }}
        >
          {title()}
        </Text>
        <If when={!isSwitching()}>
          <View class="shrink-0 flex-row items-center gap-1.5">
            <If when={spares().length === 1}>
              {() => {
                const spare = spares()[0]!;
                const name = accountDisplayName(spare);
                return (
                  <Button
                    testID={`task-account-limit-switch-${spare.id}`}
                    disabled={switchingSessionAccount() !== null}
                    onPress={() => switchOne(spare.id, name)}
                    class="h-6 shrink-0 flex-row items-center justify-center rounded-[7px] bg-foreground px-2.5 active:opacity-85"
                  >
                    <Text class="text-[12px] font-medium text-background">
                      {switchingSessionAccount() === spare.id
                        ? t("taskAccount.switching")
                        : t("taskAccount.switchAccount")}
                    </Text>
                  </Button>
                );
              }}
            </If>
            <If when={spares().length >= 2}>
              <MenuButton
                testID="task-account-limit-switch-menu"
                above
                disabled={switchingSessionAccount() !== null}
                accessibilityLabel={t("taskAccount.switchAccount")}
                items={spareMenuItems}
                class="h-6 shrink-0 flex-row items-center gap-1 rounded-[7px] bg-foreground px-2.5 active:opacity-85"
              >
                <Text class="text-[12px] font-medium text-background">
                  {switchingSessionAccount() !== null ? t("taskAccount.switching") : t("taskAccount.switchAccount")}
                </Text>
                <Icon name="chevron-down" size={12} tone="primary-fg" />
              </MenuButton>
            </If>
            <If when={spares().length === 0 && st().status === "no-other-account" && canSignInAnotherAccount(st())}>
              <LineAction
                testID="task-account-limit-login"
                label={t("taskAccount.signInNew")}
                onPress={() => triggerTaskAccountLogin(st())}
              />
            </If>
            <If when={waiting() !== null && !armed()}>
              <LineAction
                testID="task-quota-resume-enable"
                label={t("quotaResume.enableButton")}
                busy={resumeAction.pendingKey() === "enable" || (updating() && !armed())}
                disabled={updating()}
                onPress={() => runToggleResume(true)}
              />
            </If>
            <ModelPickerPopover
              open={() => pickerOpen()}
              onOpenChange={(open) => pickerOpen.set(open)}
              notice={() => limitSignIn(st())}
              placement="bottom"
              popoverTestID="task-limit-model-picker"
              triggerTestID="task-account-limit-model"
              showQuota
              offset={8}
              renderTrigger={({ measure, toggle }) => (
                <Button
                  testID="task-account-limit-model"
                  onPress={() => {
                    const todo = props.todo();
                    if (todo) selectView({ kind: "worker", todoId: todo.id, projectId: todo.projectId ?? null });
                    toggle();
                  }}
                  class={`h-6 shrink-0 flex-row items-center justify-center rounded-[7px] px-2 ${FILL.idle} active:bg-foreground/[0.14]`}
                >
                  {measure}
                  <Text class="text-[12px] font-medium text-foreground">{t("taskAccount.swapModel")}</Text>
                </Button>
              )}
            />
            <If when={armed()}>
              <LineAction
                testID="task-quota-resume-cancel"
                label={t("quotaResume.cancelLine")}
                busy={resumeAction.pendingKey() === "cancel" || (updating() && armed())}
                disabled={updating()}
                onPress={() => runToggleResume(false)}
              />
            </If>
          </View>
        </If>
      </View>
      <If when={waiting() !== null}>
        <InlineErrorSlot
          compact
          slotHeight={32}
          slotTestID="task-quota-resume-error-slot"
          testID="task-quota-resume-error"
          message={resumeAction.error()}
          onDismiss={resumeAction.clearError}
        />
      </If>
      </View>
    </If>
  );
}
