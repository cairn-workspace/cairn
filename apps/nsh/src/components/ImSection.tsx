import { confirmThen } from "./GeneralSection";
import { platform, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { dedupeImChannels, type ImChannelRow } from "../lib/settings-presenters";
import {
  loadSettingsSection,
  settingsCache,
  answerImRequest,
  openWechatLogin,
  removeIm,
  retryIm,
  slackFormOpen,
} from "../store/app-store";
import { AppBrandTile, Icon } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";
import { InlineError } from "../ui/feedback";
import { SkeletonRows } from "../ui/loading";
import {
  MacButton,
  NativePopover,
  SettingsGroup,
  SettingsRow,
  StatusDot,
} from "../ui/primitives";

const IM_STATUS_LABELS: Record<string, string> = {
  get ready() { return t("settings.im.ready"); },
  get connecting() { return t("settings.im.connecting"); },
  get degraded() { return t("settings.im.degraded"); },
  get expired() { return t("settings.im.expired"); },
  get error() { return t("settings.im.error"); },
};
const imStatusLabel = (status: string) => IM_STATUS_LABELS[status] ?? status;

export function ImSection() {
  const entry = () => settingsCache().im;
  const managedKey = signal("");
  const busyAction = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const runImAction = async (key: string, work: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    if (busyAction()) return;
    actionError.set(null);
    busyAction.set(key);
    try {
      const res = await work();
      if (!res.ok) actionError.set(res.error);
    } finally {
      busyAction.set(null);
    }
  };
  const connections = () => {
    const arr = (entry()?.data as { connections?: unknown[] } | undefined)?.connections ?? [];
    return arr.map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        platform: String(r.platform ?? "im"),
        label: String(r.accountLabel ?? r.platform ?? "IM"),
        status: String(r.status ?? "pending"),
      };
    });
  };
  const channels = (): ImChannelRow[] => dedupeImChannels(connections());
  const requests = () =>
    ((entry()?.data as { requests?: Record<string, unknown>[] } | undefined)?.requests ?? [])
      .filter((r) => r.status === "pending")
      .map((r) => ({ id: String(r.id), name: String(r.senderName ?? r.senderId ?? ""), platform: String(r.platform ?? "") }));

  return (
    <View class="gap-4">
      <If when={Boolean(entry()?.error)}>
        <InlineError
          testID="im-load-error"
          message={t("settings.im.loadError")}
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("im", { force: true })}
        />
      </If>

      <If when={actionError()}>
        {(message) => (
          <View
            testID="im-action-error"
            role="alert"
            style={{ borderCurve: "continuous" }}
            class="flex-row items-center gap-2 rounded-lg bg-status-error-soft px-3 py-2"
          >
            <Icon name="info" size={16} tone="error" />
            <Text class="min-w-0 flex-1 text-[13px] leading-[18px] text-status-error">{message()}</Text>
            <Button
              testID="im-action-error-dismiss"
              accessibilityLabel={t("phoneSessions.dismissError")}
              onPress={() => actionError.set(null)}
              class={`h-6 w-6 shrink-0 items-center justify-center rounded-md ${FILL.idle}`}
            >
              <Icon name="close" size={12} tone="muted" />
            </Button>
          </View>
        )}
      </If>

      <If when={requests().length > 0}>
        <SettingsGroup title={t("settings.im.pendingGroup")}>
          <Each of={requests()} key={(r) => r.id}>
            {(r) => (
              <SettingsRow label={r().name} description={t("settings.im.from", { platform: r().platform === "wechat" ? t("settings.im.wechat") : "Slack" })}>
                <View class="flex-row gap-2">
                  <MacButton
                    testID={`im-reject-${r().id}`}
                    label={t("settings.im.reject")}
                    busy={busyAction() === `reject:${r().id}`}
                    disabled={busyAction() !== null}
                    onPress={() => void runImAction(`reject:${r().id}`, () => answerImRequest(r().id, "reject"))}
                  />
                  <MacButton
                    testID={`im-approve-${r().id}`}
                    label={t("settings.im.approve")}
                    busy={busyAction() === `approve:${r().id}`}
                    disabled={busyAction() !== null}
                    onPress={() => void runImAction(`approve:${r().id}`, () => answerImRequest(r().id, "approve"))}
                  />
                </View>
              </SettingsRow>
            )}
          </Each>
        </SettingsGroup>
      </If>

      <SettingsGroup title={t("settings.im.channelsGroup")}>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.im.loading")} count={2} />
        </If>
        <Each of={entry()?.data ? channels() : []} key={(ch) => ch.key}>
          {(ch) => {
            const isOpen = () => managedKey() === ch().key;
            return (
              <View class="min-h-[58px] flex-row items-center gap-3 py-2.5 border-b-[0.5px] border-hairline last:border-b-0">
                <AppBrandTile slug={ch().slug} name={ch().name} size={32} />
                <View class="flex-1 min-w-0 gap-0.5">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-[13px] font-medium text-foreground">{ch().name}</Text>
                    <If when={ch().connected}>
                      <StatusDot tone={ch().statusTone} size={6} />
                      <Text class="text-[11px] text-muted-foreground">{ch().statusLabel}</Text>
                    </If>
                  </View>
                  <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {ch().accountLabel}
                  </Text>
                </View>
                <If when={!ch().connected}>
                  <MacButton
                    testID={`im-connect-${ch().key}`}
                   
                    label={t("settings.im.connect")}
                    onPress={() => (ch().key === "wechat" ? void openWechatLogin() : slackFormOpen.set(true))}
                  />
                </If>
                <If when={ch().connected}>
                  <NativePopover
                    testID={`im-detail-${ch().key}`}
                    open={isOpen()}
                    onOpenChange={(next) => {
                      if (next) managedKey.set(ch().key);
                      else if (managedKey() === ch().key) managedKey.set("");
                    }}
                    zoom={1}
                    width={320}
                    estimatedHeight={150}
                    placement="bottom"
                    align="end"
                    offset={6}
                    trigger={({ measure, toggle }) => (
                      <View class="relative">
                        {measure}
                        <MacButton label={t("settings.im.manage")} onPress={toggle} />
                      </View>
                    )}
                  >
                    <View class="p-4 gap-2.5">
                      <View class="flex-row items-center gap-2 pb-2 border-b-[0.5px] border-hairline">
                        <AppBrandTile slug={ch().slug} name={ch().name} size={26} />
                        <Text class="text-[13px] font-semibold text-foreground">{ch().name}</Text>
                      </View>
                      <Each of={ch().rawConnections} key={(c) => c.id}>
                        {(c) => (
                          <View class="flex-row items-center gap-2">
                            <View class="min-w-0 flex-1">
                              <Text class="text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                                {c().label}
                              </Text>
                              <Text class="text-[11px] text-muted-foreground">{imStatusLabel(c().status)}</Text>
                            </View>
                            <If when={c().status !== "ready"}>
                              <MacButton
                                testID={`im-reconnect-${c().id}`}
                                label={t("settings.im.reconnect")}
                                busy={busyAction() === `retry:${c().id}`}
                                disabled={busyAction() !== null}
                                onPress={() => void runImAction(`retry:${c().id}`, () => retryIm(c().id))}
                              />
                            </If>
                            <MacButton
                              testID={`im-remove-${c().id}`}
                              label={t("settings.im.disconnect")}
                              busy={busyAction() === `remove:${c().id}`}
                              disabled={busyAction() !== null}
                              onPress={() => {
                                managedKey.set("");
                                void confirmThen(t("settings.im.disconnectTitle", { label: c().label }), t("settings.im.disconnectDesc"), t("settings.im.disconnect"), () => runImAction(`remove:${c().id}`, () => removeIm(c().id)));
                              }}
                            />
                          </View>
                        )}
                      </Each>
                      <MacButton
                       
                        label={t("settings.im.addAccount")}
                        onPress={() => {
                          managedKey.set("");
                          if (ch().key === "wechat") void openWechatLogin();
                          else slackFormOpen.set(true);
                        }}
                      />
                    </View>
                  </NativePopover>
                </If>
              </View>
            );
          }}
        </Each>
      </SettingsGroup>
    </View>
  );
}

