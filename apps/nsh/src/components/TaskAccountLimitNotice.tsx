import { Text, View } from "nsh";
import { accountDisplayName, type TaskAccountState } from "../lib/task-account";
import { switchingSessionAccount, switchTaskSessionAccount } from "../store/app-store";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { signInForTask } from "../ui/task-account-menu";

export function TaskAccountLimitNotice(props: {
  state: () => TaskAccountState;
  onOpenModelPicker: () => void;
}) {
  const st = () => props.state();
  const busyId = () => switchingSessionAccount();

  return (
    <If when={st().status !== "unsupported" && st().rateLimited}>
      <View testID="task-account-limit-notice" class="w-full gap-1">
        <EventDivider testID="task-account-limit-divider">
          <Text
            testID={
              st().status === "offline"
                ? "task-account-limit-offline"
                : st().status === "no-other-account"
                  ? "task-account-limit-no-account"
                  : undefined
            }
            class="shrink text-[13px] text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {st().switching
              ? `${st().currentAccountLabel} 额度已用完，正在自动切换账号…`
              : st().status === "offline"
                ? `${st().currentAccountLabel} 额度已用完（${st().hostName} 离线，无法切换账号）`
                : st().status === "no-other-account"
                  ? `${st().currentAccountLabel} 额度已用完（${st().hostName} 暂无其他可用账号）`
                  : `${st().currentAccountLabel} 额度已用完，任务已暂停`}
          </Text>
          <If when={st().status === "switchable"}>
            <Each of={st().otherAccounts} key={(a) => a.id}>
              {(acc) => {
                const label = () => accountDisplayName(acc());
                return (
                  <DividerAction
                    testID={`task-account-limit-switch-${acc().id}`}
                    label={busyId() === acc().id ? "切换中…" : `换到 ${label()} 继续`}
                    disabled={busyId() !== null}
                    onPress={() => {
                      const sid = st().sessionId;
                      if (sid) void switchTaskSessionAccount(sid, acc().id, label());
                    }}
                  />
                );
              }}
            </Each>
          </If>
          <If when={st().status === "no-other-account" && st().canSignIn}>
            <DividerAction
              testID="task-account-limit-login"
              label="登录新账号"
              onPress={() => signInForTask(st())}
            />
          </If>
          <DividerAction
            testID="task-account-limit-model"
            label="换模型"
            onPress={props.onOpenModelPicker}
          />
        </EventDivider>
      </View>
    </If>
  );
}

