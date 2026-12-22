import { signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import {
  accountDisplayName,
  accountLoginModeFor,
  type TaskAccountState,
} from "../lib/task-account";
import {
  appZoom,
  beginAccountLogin,
  switchingSessionAccount,
  switchTaskSessionAccount,
} from "../store/app-store";
import { EngineMark, Icon } from "../ui/icons";
import { NativeTooltip } from "../ui/native-tooltip";
import { OptionDetail, OptionRow } from "../ui/option-row";
import { MacButton, NativePopover, NativePressButton, StatusDot } from "../ui/primitives";
import { NOTICE_CARD_STYLE, OPTION_ROW } from "../ui/surface-tokens";

function triggerTaskAccountLogin(state: TaskAccountState, onClose?: () => void) {
  if (!state.hostId || !state.vendor) return;
  const target = { hostId: state.hostId, hostName: state.hostName, vendor: state.vendor, window: "main" as const };
  const mode = accountLoginModeFor(state.vendor, state.slot);
  onClose?.();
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

export function TaskAccountPopover(props: { state: () => TaskAccountState }) {
  const open = signal(false);
  const st = () => props.state();
  const busyId = () => switchingSessionAccount();

  const pick = (accountId: string, label: string) => {
    const cur = st();
    if (!cur.sessionId || cur.status === "offline" || accountId === cur.currentAccountId) {
      open.set(false);
      return;
    }
    open.set(false);
    void switchTaskSessionAccount(cur.sessionId, accountId, label);
  };

  return (
    <If when={st().status !== "unsupported"}>
      <NativePopover
        testID="task-account-popover"
        zoom={appZoom()}
        open={open()}
        onOpenChange={(next) => open.set(next)}
        width={300}
        estimatedHeight={220}
        placement="bottom"
        align="end"
        offset={8}
        trigger={({ measure, toggle, warmAnchor }) => (
          <NativeTooltip
            text="切换任务账号（留在原机器、原工作区继续）"
            disabled={open()}
            testID="tooltip-task-account"
          >
            <NativePressButton
              testID="task-account-trigger"
              active={open()}
              onHover={warmAnchor}
              onPressDown={toggle}
              accessibilityLabel={`任务账号，${st().currentAccountLabel}`}
              class="h-7 max-w-[180px] rounded-full px-2.5 flex-row items-center gap-1.5"
            >
              {measure}
              <If when={st().vendor}>
                {(vendor) => <EngineMark runtime={vendor()} size={13} />}
              </If>
              <Text
                class="min-w-0 shrink text-[12.5px] font-medium text-foreground"
                style={{ numberOfLines: 1 }}
              >
                {busyId() ? "切换中…" : st().currentAccountLabel}
              </Text>
              <Icon name="chevron-down" size={11} tone="muted" />
            </NativePressButton>
          </NativeTooltip>
        )}
      >
        <View class="p-2 gap-1.5">
          <View class="px-2 pt-1 pb-1.5 border-b-[0.5px] border-foreground/[0.08] gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <StatusDot tone={st().online ? "running" : "neutral"} size={6} />
              <Text
                class="text-[12.5px] font-semibold text-foreground flex-1"
                style={{ numberOfLines: 1 }}
              >
                {st().hostName}
              </Text>
              <Text class="text-[11.5px] text-muted-foreground">
                {st().online ? "在线" : "离线"}
              </Text>
            </View>
            <Text class="text-[11.5px] text-muted-foreground">
              留在原机器、原工作区接着原对话继续
            </Text>
          </View>

          <If when={st().status === "offline"}>
            <View testID="task-account-offline" class="px-2 py-2 gap-1">
              <Text class="text-[12.5px] text-status-waiting font-medium">
                {st().hostName} 当前离线，无法切换账号
              </Text>
              <Text class="text-[12px] text-muted-foreground">
                当前仍保持账号 {st().currentAccountLabel} 不变，待执行机恢复在线后再试。
              </Text>
            </View>
          </If>

          <If when={st().status !== "offline"}>
            <View class="gap-0.5">
              <Each of={st().accounts} key={(a) => a.id}>
                {(acc) => {
                  const isCurrent = () => acc().id === st().currentAccountId;
                  const label = () => accountDisplayName(acc());
                  return (
                    <OptionRow
                      testID={`task-account-option-${acc().id}`}
                      icon={
                        st().vendor ? (
                          <EngineMark runtime={st().vendor!} size={OPTION_ROW.iconPx} />
                        ) : undefined
                      }
                      label={label()}
                      selected={isCurrent()}
                      onPressDown={() => pick(acc().id, label())}
                      trailing={
                        <View class="flex-row items-center gap-1.5">
                          <If when={Boolean(acc().identity && acc().label)}>
                            <OptionDetail text={acc().identity ?? ""} />
                          </If>
                          <If when={isCurrent()}>
                            <Icon name="check" size={13} tone="fg" />
                          </If>
                        </View>
                      }
                    />
                  );
                }}
              </Each>
            </View>

            <If when={st().status === "no-other-account"}>
              <View testID="task-account-empty" class="px-2 py-1.5 gap-0.5">
                <Text class="text-[12px] text-muted-foreground leading-[17px]">
                  {st().hostName} 上暂无其他可用的 {st().vendorLabel} 账号，无法直接切换。
                </Text>
              </View>
            </If>

            <If when={st().canSignIn}>
              <View class="pt-1 border-t-[0.5px] border-foreground/[0.08]">
                <OptionRow
                  testID="task-account-login-btn"
                  selected={false}
                  icon={<Icon name="plus" size={OPTION_ROW.iconPx} tone="muted" />}
                  label="在这台机器上登录账号"
                  onPressDown={() => triggerTaskAccountLogin(st(), () => open.set(false))}
                />
              </View>
            </If>
          </If>
        </View>
      </NativePopover>
    </If>
  );
}


export function TaskAccountLimitNotice(props: {
  state: () => TaskAccountState;
  onOpenModelPicker: () => void;
}) {
  const st = () => props.state();
  const busyId = () => switchingSessionAccount();

  return (
    <If when={st().status !== "unsupported" && st().rateLimited}>
      <View
        testID="task-account-limit-notice"
        style={NOTICE_CARD_STYLE}
        class="w-full max-w-[820px] self-center border-[0.5px] border-hairline bg-card px-4 py-3 gap-2.5"
      >
        <View class="gap-1">
          <View class="flex-row items-center gap-2">
            <StatusDot tone="waiting" size={6} />
            <Text class="text-[13px] font-medium text-foreground">
              {st().switching
                ? `${st().currentAccountLabel} 额度已用完，正在自动切换账号…`
                : `${st().currentAccountLabel} 额度已用完，任务已暂停`}
            </Text>
          </View>
          <If when={st().status === "offline"}>
            <Text testID="task-account-limit-offline" class="text-[12px] text-muted-foreground">
              {st().hostName} 当前离线，无法切换账号，当前账号保持不变。
            </Text>
          </If>
          <If when={st().status === "no-other-account"}>
            <Text testID="task-account-limit-no-account" class="text-[12px] text-muted-foreground">
              {st().hostName} 上暂无其他可用的 {st().vendorLabel} 账号，可先在这台机器上登录新账号或切换模型。
            </Text>
          </If>
          <If when={st().status === "switchable"}>
            <Text class="text-[12px] text-muted-foreground">
              选择 {st().hostName} 上的其他 {st().vendorLabel} 账号，在原工作区直接继续：
            </Text>
          </If>
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          <If when={st().status === "switchable"}>
            <Each of={st().otherAccounts} key={(a) => a.id}>
              {(acc) => {
                const label = () => accountDisplayName(acc());
                return (
                  <MacButton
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
            <MacButton
              testID="task-account-limit-login"
              label="在这台机器上登录账号"
              onPress={() => triggerTaskAccountLogin(st())}
            />
          </If>
          <MacButton
            testID="task-account-limit-model"
            label="换模型"
            onPress={props.onOpenModelPicker}
          />
        </View>
      </View>
    </If>
  );
}

