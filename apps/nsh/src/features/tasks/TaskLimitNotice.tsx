import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { providerName } from "../../lib/format";
import { accountRemainingSummary } from "../../lib/model-quota";
import {
  accountDisplayName,
  canSignInAnotherAccount,
  isTaskAccountSwitching,
  type TaskAccountState,
  taskAccountSwitchStoppedReason,
} from "../../lib/task-account";
import { quotaResumeArmed, quotaResumeTime } from "../../lib/task-standing";
import { automaticSwitching } from "../../store/account-switching";
import {
  quotaResumeBusyTodoId,
  switchingSessionAccount,
  switchTaskSessionAccount,
  toggleTodoQuotaResume,
} from "../../store/app-store";
import { Icon } from "../../ui/icons";
import { useFallibleAction } from "../../ui/fallible-action";
import { CopyButton } from "../../ui/copy-button";
import { QuietDetail, QuietLine } from "../../ui/event-divider";
import { InlineErrorSlot } from "../../ui/feedback";
import { Spinner } from "../../ui/loading";
import { MenuButton } from "../../ui/menu-button";
import { FILL } from "../../ui/surface-tokens";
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
  if (state.switching || !state.rateLimited || state.status !== "no-other-account" || !canSignInAnotherAccount(state)) return null;
  return {
    text: t("taskLimit.quota", { label: limitedAccount(state) }),
    label: t("taskAccount.signInNew"),
    onPress: () => triggerTaskAccountLogin(state),
  };
}

function waitingTodo(todo: CairnTodo | null | undefined, state: TaskAccountState): CairnTodo | null {
  if (!todo?.quotaWait || todo.phase === "done" || todo.phase === "cancelled") return null;
  const status = state.sessionStatus;
  const runs = status === "active" || status === "opening" || status === "warm_idle";
  return runs && !state.rateLimited ? null : todo;
}

export function taskLimitShown(todo: CairnTodo | null | undefined, state: TaskAccountState): boolean {
  if (isTaskAccountSwitching(state, automaticSwitching())) return false;
  return waitingTodo(todo, state) !== null || (state.status !== "unsupported" && state.rateLimited);
}

export function TaskLimitLine(props: {
  /** What the provider said, as it arrived. */
  reason: () => string;
  todo: () => CairnTodo | null | undefined;
  state: () => TaskAccountState;
}) {
  const resumeAction = useFallibleAction<"enable" | "cancel">({ resetOn: () => props.todo()?.id });
  const st = () => props.state();
  const waiting = () => waitingTodo(props.todo(), st());
  const armed = () => quotaResumeArmed(waiting());
  const spares = () => st().eligibleSpares;
  const unavailableReasonText = () => {
    if (spares().length > 0 || st().otherAccounts.length === 0) return null;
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
    if (spares().length === 0) return null;
    switch (taskAccountSwitchStoppedReason(st(), automaticSwitching())) {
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

  return (
    <If when={taskLimitShown(props.todo(), st())}>
      <QuietLine
        testID="task-limit-line"
        toggleTestID="task-limit-detail"
        label={t(waiting()?.quotaWait?.kind === "capacity" ? "format.rateLimited" : "format.quotaUsedUp")}
        detail={() => (
          <QuietDetail testID="task-limit-detail-card">
            <Text testID="task-account-limit-title" class="text-[13px] leading-[20px] text-foreground">
              {title()}
            </Text>
            <If when={props.reason()}>
              {(reason) => (
                <View class="flex-row items-start justify-between gap-2">
                  <Text testID="task-limit-reason" class="min-w-0 flex-1 text-[13px] leading-[20px] text-muted-foreground" style={{ userSelect: "text" }}>
                    {reason()}
                  </Text>
                  <CopyButton testID="task-limit-copy" text={reason} label={t("convParts.copy")} copiedLabel={t("convParts.copied")} />
                </View>
              )}
            </If>
            <View class="-ml-2 flex-row flex-wrap items-center gap-1.5">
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
            <InlineErrorSlot
              compact
              testID="task-quota-resume-error"
              message={resumeAction.error()}
              onDismiss={resumeAction.clearError}
            />
          </QuietDetail>
        )}
      />
    </If>
  );
}
