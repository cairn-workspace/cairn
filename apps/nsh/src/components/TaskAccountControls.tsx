import { signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { t } from "../i18n";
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
import { CardActionPill, InlineActionCard } from "../ui/action-card";
import { OPTION_ROW } from "../ui/surface-tokens";

function triggerTaskAccountLogin(state: TaskAccountState, onClose?: () => void) {
  if (!state.hostId || !state.vendor) return;
  const target = { hostId: state.hostId, hostName: state.hostName, vendor: state.vendor, window: "main" as const };
  const mode = accountLoginModeFor(state.vendor, state.slot);
  onClose?.();
  if (mode === "replace") {
    const held = state.slot?.accounts?.[0];
    void AlertDialog.show({
      title: t("taskAccount.replaceTitle", { vendor: state.vendorLabel }),
      description: t("taskAccount.replaceDesc", {
        host: state.hostName,
        vendor: state.vendorLabel,
        held: held?.identity ?? held?.label ?? t("taskAccount.currentFallback"),
      }),
      actions: [
        { id: "cancel", label: t("taskAccount.cancel"), role: "cancel" },
        { id: "replace", label: t("taskAccount.replace"), role: "destructive" },
      ],
    }).then((answer) => {
      if (answer.action === "replace") void beginAccountLogin({ ...target, mode: "replace" });
    });
    return;
  }
  void beginAccountLogin(mode ? { ...target, mode } : target);
}

export function TaskAccountPopover(props: { state: () => TaskAccountState; placement?: "top" | "bottom" }) {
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
        placement={props.placement ?? "bottom"}
        align="end"
        offset={8}
        trigger={({ measure, toggle, warmAnchor }) => (
          <NativeTooltip
            text={t("taskAccount.switchTooltip")}
            disabled={open()}
            testID="tooltip-task-account"
          >
            <NativePressButton
              testID="task-account-trigger"
              active={open()}
              onHover={warmAnchor}
              onPressDown={toggle}
              accessibilityLabel={t("taskAccount.triggerLabel", { label: st().currentAccountLabel })}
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
                {busyId() ? t("taskAccount.switching") : st().currentAccountLabel}
              </Text>
              <Icon name="chevron-down" size={16} tone="muted" />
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
                {st().online ? t("taskAccount.online") : t("taskAccount.offline")}
              </Text>
            </View>
            <Text class="text-[11.5px] text-muted-foreground">
              {t("taskAccount.popoverHint")}
            </Text>
          </View>

          <If when={st().status === "offline"}>
            <View testID="task-account-offline" class="px-2 py-2 gap-1">
              <Text class="text-[12.5px] text-status-waiting font-medium">
                {t("taskAccount.hostOffline", { host: st().hostName })}
              </Text>
              <Text class="text-[12px] text-muted-foreground">
                {t("taskAccount.hostOfflineDetail", { label: st().currentAccountLabel })}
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
                            <Icon name="check" size={16} tone="fg" />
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
                  {t("taskAccount.noOtherAccounts", { host: st().hostName, vendor: st().vendorLabel })}
                </Text>
              </View>
            </If>

            <If when={st().canSignIn}>
              <View class="pt-1 border-t-[0.5px] border-foreground/[0.08]">
                <OptionRow
                  testID="task-account-login-btn"
                  selected={false}
                  icon={<Icon name="plus" size={OPTION_ROW.iconPx} tone="muted" />}
                  label={t("taskAccount.signInOnHost")}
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
      <InlineActionCard testID="task-account-limit-notice" class="w-full p-3 gap-2.5">
        <View class="flex-row items-center gap-2.5">
          <View
            style={{ borderCurve: "continuous" }}
            class="h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background"
          >
            <If when={st().vendor} else={<Icon name="gauge" size={15} tone="waiting" />}>
              {(vendor) => <EngineMark runtime={vendor()} size={15} />}
            </If>
          </View>
          <Text
            testID={
              st().status === "offline"
                ? "task-account-limit-offline"
                : st().status === "no-other-account"
                  ? "task-account-limit-no-account"
                  : undefined
            }
            class="min-w-0 flex-1 text-[13px] font-medium text-foreground"
            style={{ numberOfLines: 2 }}
          >
            {st().switching
              ? t("taskAccount.exhaustedSwitching", { label: st().currentAccountLabel })
              : st().status === "offline"
                ? t("taskAccount.exhaustedOffline", { label: st().currentAccountLabel, host: st().hostName })
                : st().status === "no-other-account"
                  ? t("taskAccount.exhaustedNoOther", { label: st().currentAccountLabel, host: st().hostName })
                  : t("taskAccount.exhaustedPaused", { label: st().currentAccountLabel })}
          </Text>
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5 pl-[38px]">
          <If when={st().status === "switchable"}>
            <Each of={st().otherAccounts} key={(a) => a.id}>
              {(acc) => {
                const label = () => accountDisplayName(acc());
                return (
                  <CardActionPill
                    testID={`task-account-limit-switch-${acc().id}`}
                    label={busyId() === acc().id ? t("taskAccount.switching") : t("taskAccount.switchTo", { label: label() })}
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
            <CardActionPill
              testID="task-account-limit-login"
              label={t("taskAccount.signInNew")}
              onPress={() => triggerTaskAccountLogin(st())}
            />
          </If>
          <CardActionPill
            testID="task-account-limit-model"
            label={t("taskAccount.swapModel")}
            onPress={props.onOpenModelPicker}
          />
        </View>
      </InlineActionCard>
    </If>
  );
}
