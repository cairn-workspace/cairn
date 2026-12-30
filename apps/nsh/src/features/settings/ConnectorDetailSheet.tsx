import { linkedSignal, Text, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import { t } from "../../i18n";
import { formatRelativeAge } from "../../lib/format";
import { fieldWidth } from "../../lib/phone";
import { formatConnectorTransport } from "../../lib/settings-presenters";
import { type ConnectedApp, appNeedsLogin } from "../../store/app-store";
import { loginAppResult, removeAppResult, updateConnectorLabel } from "../../store/app-store/settings";
import { AppScroll } from "../../ui/app-scroll";
import { CopyButton } from "../../ui/copy-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { SHEET_INPUT } from "../../ui/fields";
import { AppBrandTile } from "../../ui/icons";
import { MacButton, StatusBadge, type Tone } from "../../ui/primitives";
import { FormSheet, SheetCard, SheetRow } from "../../ui/settings-parts";

function statusMeta(app: ConnectedApp): { label: string; tone: Tone } {
  if (appNeedsLogin(app)) return { label: t("apps.detailStatusNeedsAuth"), tone: "waiting" };
  if (app.status === "error") return { label: t("apps.detailStatusError"), tone: "error" };
  if (app.status === "connected" || app.status === "ready" || app.status === "active") {
    return { label: t("apps.detailStatusConnected"), tone: "running" };
  }
  return { label: app.status || t("apps.detailStatusConnected"), tone: "neutral" };
}

export function ConnectorDetailSheet(props: {
  app: ConnectedApp | null;
  onClose: () => void;
}) {
  const labelInput = linkedSignal(() => props.app?.title ?? "");
  const action = useFallibleAction<"save" | "reconnect" | "remove">({
    resetOn: () => [props.app?.id, labelInput()],
  });

  const current = () => props.app;
  const trimmedLabel = () => labelInput().trim();
  const labelChanged = () => {
    const app = current();
    return Boolean(app && trimmedLabel().length > 0 && trimmedLabel() !== app.title);
  };
  const endpointText = () => {
    const app = current();
    if (!app) return "";
    if (app.url) return app.url;
    if (app.command) return [app.command, ...(app.args ?? [])].filter(Boolean).join(" ");
    return "";
  };
  const canReconnect = () => {
    const app = current();
    if (!app) return false;
    return app.transport !== "stdio" && app.authKind !== "none";
  };
  const toolList = () => current()?.tools ?? [];
  const toolCount = () => {
    const app = current();
    if (!app) return 0;
    return app.toolCount ?? app.tools?.length ?? 0;
  };
  const optionEntries = () => Object.entries(current()?.options ?? {});
  const machineEntries = () => Object.entries(current()?.machineAvailability ?? {});

  const close = () => {
    action.clearError();
    props.onClose();
  };

  const saveLabel = async () => {
    const app = current();
    if (!app || !labelChanged()) return;
    await action.run(() => updateConnectorLabel(app.id, trimmedLabel()), {
      key: "save",
      fallbackError: t("apps.detailSaveFailed"),
    });
  };

  const reconnect = async () => {
    const app = current();
    if (!app) return;
    await action.run(() => loginAppResult(app.id), {
      key: "reconnect",
      fallbackError: t("storeSettings.openLoginFailed"),
    });
  };

  const confirmRemove = async () => {
    const app = current();
    if (!app) return;
    const answer = await AlertDialog.show({
      title: t("apps.removeTitle", { title: app.title }),
      description: t("apps.removeDesc"),
      actions: [
        { id: "cancel", label: t("apps.cancel"), role: "cancel" },
        { id: "delete", label: t("apps.remove"), role: "destructive" },
      ],
    });
    if (answer.action !== "delete") return;
    const ok = await action.run(() => removeAppResult(app.id), {
      key: "remove",
      fallbackError: t("storeSettings.removeFailed"),
    });
    if (ok) close();
  };

  return (
    <FormSheet
      testID="connector-detail-sheet"
      open={current() !== null}
      width={540}
      icon={
        current() ? (
          <AppBrandTile slug={current()!.slug} name={current()!.title} size={24} />
        ) : undefined
      }
      title={current()?.title ?? ""}
      named
      confirm={action.pendingKey() === "save" ? t("apps.detailSaving") : t("apps.detailSave")}
      busy={action.pendingKey() === "save"}
      disabled={!labelChanged() || action.pending()}
      error={action.error()}
      onDismissError={action.clearError}
      footer={
        <View class="flex-row items-center gap-2">
          <If when={canReconnect()}>
            <MacButton
              testID="connector-detail-reconnect"
              label={
                action.pendingKey() === "reconnect"
                  ? t("apps.detailReconnecting")
                  : t("apps.detailReconnect")
              }
              busy={action.pendingKey() === "reconnect"}
              disabled={action.pending()}
              onPress={() => void reconnect()}
            />
          </If>
          <MacButton
            testID="connector-detail-remove"
            label={
              action.pendingKey() === "remove"
                ? t("apps.detailRemoving")
                : t("apps.remove")
            }
            busy={action.pendingKey() === "remove"}
            disabled={action.pending()}
            onPress={() => void confirmRemove()}
          />
        </View>
      }
      onConfirm={() => void saveLabel()}
      onClose={close}
    >
      <If when={current()}>
        {(app) => {
          const st = () => statusMeta(app());
          return (
            <View class="gap-3">
              <SheetCard>
                <SheetRow label={t("apps.nameLabel")}>
                  <Input
                    testID="connector-detail-label"
                    value={labelInput()}
                    onChange={(e) => labelInput.set(e.value)}
                    onSubmit={() => void saveLabel()}
                    class={SHEET_INPUT}
                    style={{ width: fieldWidth(260) }}
                  />
                </SheetRow>
                <SheetRow label={t("apps.detailStatus")}>
                  <View testID="connector-detail-status">
                    <StatusBadge label={st().label} tone={st().tone} />
                  </View>
                </SheetRow>
                <If when={Boolean(app().statusReason)}>
                  <SheetRow label={t("apps.detailReason")}>
                    <Text
                      testID="connector-detail-status-reason"
                      class={`max-w-[280px] text-right text-[12px] ${
                        st().tone === "waiting"
                          ? "text-status-waiting"
                          : st().tone === "error"
                            ? "text-status-error"
                            : "text-muted-foreground"
                      }`}
                    >
                      {app().statusReason ?? ""}
                    </Text>
                  </SheetRow>
                </If>
                <SheetRow label={t("apps.detailTransport")}>
                  <Text testID="connector-detail-transport" class="text-[12px] text-muted-foreground">
                    {formatConnectorTransport(app().transport)}
                  </Text>
                </SheetRow>
                <If when={endpointText().length > 0}>
                  <SheetRow label={app().url ? t("apps.detailEndpoint") : t("apps.detailCommand")}>
                    <View class="max-w-[290px] flex-row items-center gap-1.5">
                      <Text
                        testID="connector-detail-endpoint"
                        class="min-w-0 flex-1 font-mono text-[12px] text-foreground"
                        style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                      >
                        {endpointText()}
                      </Text>
                      <CopyButton
                        testID="connector-detail-copy-endpoint"
                        text={endpointText}
                        label={t("connect.copyUrl")}
                        copiedLabel={t("connect.copiedUrl")}
                      />
                    </View>
                  </SheetRow>
                </If>
                <If when={Boolean(app().authKind)}>
                  <SheetRow label={t("apps.detailAuth")}>
                    <Text testID="connector-detail-auth" class="font-mono text-[12px] text-muted-foreground">
                      {app().authKind ?? ""}
                    </Text>
                  </SheetRow>
                </If>
                <If when={Boolean(app().account)}>
                  <SheetRow label={t("apps.detailAccount")}>
                    <Text testID="connector-detail-account" class="text-[12px] text-foreground">
                      {app().account ?? ""}
                    </Text>
                  </SheetRow>
                </If>
                <SheetRow label={t("apps.detailCheckedAt")}>
                  <Text testID="connector-detail-checked-at" class="text-[12px] text-muted-foreground">
                    {app().checkedAt ? formatRelativeAge(app().checkedAt!) : t("apps.detailNeverChecked")}
                  </Text>
                </SheetRow>
                <If when={(app().headerNames?.length ?? 0) > 0}>
                  <SheetRow label={t("apps.detailHeaders")}>
                    <Text testID="connector-detail-headers" class="font-mono text-[12px] text-muted-foreground">
                      {(app().headerNames ?? []).join(", ")}
                    </Text>
                  </SheetRow>
                </If>
                <If when={optionEntries().length > 0}>
                  <SheetRow label={t("apps.detailOptions")}>
                    <Text testID="connector-detail-options" class="font-mono text-[12px] text-muted-foreground">
                      {optionEntries().map(([k, v]) => `${k}=${v}`).join(", ")}
                    </Text>
                  </SheetRow>
                </If>
              </SheetCard>

              <SheetCard>
                <View class="gap-2 py-2.5">
                  <View class="flex-row items-center justify-between">
                    <Text class="text-[13px] font-medium text-foreground">{t("apps.detailTools")}</Text>
                    <Text testID="connector-detail-tool-count" class="text-[12px] text-muted-foreground">
                      {toolCount() > 0
                        ? t("apps.detailToolsCount", { count: toolCount() })
                        : t("apps.detailToolsNone")}
                    </Text>
                  </View>
                  <If when={toolList().length > 0}>
                    <AppScroll testID="connector-detail-tools" class="max-h-[120px]" contentClass="gap-1">
                      <Each of={toolList()} key={(name) => name}>
                        {(name) => (
                          <Text class="font-mono text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {name()}
                          </Text>
                        )}
                      </Each>
                    </AppScroll>
                  </If>
                </View>
              </SheetCard>

              <If when={machineEntries().length > 0}>
                <SheetCard>
                  <View class="gap-1.5 py-2.5">
                    <Text class="text-[13px] font-medium text-foreground">{t("apps.detailMachines")}</Text>
                    <Each of={machineEntries()} key={([id]) => id}>
                      {(entry) => (
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="font-mono text-[12px] text-foreground">{entry()[0]}</Text>
                          <Text class="text-[12px] text-muted-foreground">
                            {entry()[1].available
                              ? t("apps.detailMachineReady")
                              : entry()[1].reason || t("apps.detailMachineUnavailable")}
                          </Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </SheetCard>
              </If>
            </View>
          );
        }}
      </If>
    </FormSheet>
  );
}
