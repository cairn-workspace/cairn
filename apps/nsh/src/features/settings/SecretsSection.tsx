import { confirmThen } from "./GeneralSection";
import { signal, Text, View } from "nsh";
import { t } from "../../i18n";
import { formatSecretDelivery, formatSecretKind } from "../../lib/settings-presenters";
import {
  loadSettingsSection,
  settingsQuery,
  settingsCache,
  secretBeingChanged,
} from "../../store/app-store";
import { removeSecretResult } from "../../store/app-store/settings";
import { useFallibleAction } from "../../ui/fallible-action";
import { Icon } from "../../ui/icons";
import { InlineError, InlineErrorSlot } from "../../ui/feedback";
import { SkeletonRows } from "../../ui/loading";
import {
  MacButton,
  NativePopover,
  PopoverDetailRow,
  SettingsGroup,
  SettingsPressRow,
} from "../../ui/primitives";

export function SecretsSection() {
  const inspectedId = signal("");
  const deleteAction = useFallibleAction<string>();
  const entry = () => settingsCache().secrets;
  const rows = () => {
    const data = entry()?.data;
    const arr = Array.isArray(data) ? data : ((data as { secrets?: unknown[] } | undefined)?.secrets ?? []);
    const q = settingsQuery().trim().toLowerCase();
    return arr
      .map((item, i) => {
        const r = item as Record<string, unknown>;
        return {
          id: String(r.id ?? i),
          name: String(r.name ?? "SECRET"),
          delivery: String(r.delivery ?? "env"),
          kind: String(r.kind ?? "secret"),
        };
      })
      .filter((r) => !q || `${r.name} ${r.delivery} ${r.kind}`.toLowerCase().includes(q));
  };

  return (
    <View class="gap-4">
      <SettingsGroup>
        <View class="h-8 border-b-[0.5px] border-hairline flex-row items-center gap-3">
          <Text class="flex-1 text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colName")}</Text>
          <Text class="w-24 text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colDelivery")}</Text>
          <Text class="w-24 text-right text-[11px] font-medium text-muted-foreground">{t("settings.secrets.colType")}</Text>
          <View class="w-5" />
        </View>
        <If when={!entry()?.data && !entry()?.error}>
          <SkeletonRows inGroup label={t("settings.secrets.loading")} icon={false} />
        </If>
        <If when={Boolean(entry()?.error)}>
          <InlineError
            testID="secrets-load-error"
            message={t("settings.secrets.loadError", { error: entry()?.error ?? "" })}
            onRetry={() => void loadSettingsSection("secrets", { force: true })}
          />
        </If>
        <If when={Boolean(entry()?.data) && rows().length === 0}>
          <View class="py-10 items-center gap-1.5">
            <Icon name="key" size={18} tone="muted" />
            <Text class="text-[13px] text-foreground">{t("settings.secrets.emptyTitle")}</Text>
            <Text class="text-[12px] text-muted-foreground">{t("settings.secrets.emptyDesc")}</Text>
          </View>
        </If>
        <Each of={rows()} key={(r) => r.id}>
          {(r, index) => {
            const isOpen = () => inspectedId() === r().id;
            return (
              <NativePopover
                testID={`secret-detail-${r().id}`}
                open={isOpen()}
                onOpenChange={(next) => {
                  if (next) inspectedId.set(r().id);
                  else if (inspectedId() === r().id) inspectedId.set("");
                }}
                zoom={1}
                width={340}
                estimatedHeight={170}
                placement="bottom"
                align="end"
                offset={6}
                trigger={({ measure, toggle }) => (
                  <SettingsPressRow testID={`secret-row-${r().id}`} last={index() === rows().length - 1} onPress={toggle}>
                    {measure}
                    <Text class="flex-1 text-[13px] font-mono text-foreground" style={{ numberOfLines: 1 }}>
                      {r().name}
                    </Text>
                    <Text class="w-24 text-[12px] text-muted-foreground">
                      {formatSecretDelivery(r().delivery)}
                    </Text>
                    <Text class="w-24 text-right text-[12px] text-muted-foreground">
                      {formatSecretKind(r().kind)}
                    </Text>
                    <View class="w-5 items-end">
                      <Icon name="chevron-right" size={16} tone="muted" />
                    </View>
                  </SettingsPressRow>
                )}
              >
                <View class="p-4 gap-3">
                  <View class="gap-0.5">
                    <Text class="text-[13px] font-semibold font-mono text-foreground">{r().name}</Text>
                    <Text class="text-[11px] text-muted-foreground">
                      {formatSecretDelivery(r().delivery)} · {formatSecretKind(r().kind)}
                    </Text>
                  </View>
                  <View class="gap-0.5">
                    <PopoverDetailRow label="delivery" value={r().delivery} mono />
                    <PopoverDetailRow label="kind" value={r().kind} mono />
                    <PopoverDetailRow label="id" value={r().id} mono />
                  </View>
                  <View class="flex-row justify-end gap-2">
                    <MacButton
                      testID="secret-delete"
                      label={t("settings.secrets.delete")}
                      busy={deleteAction.pendingKey() === r().id}
                      disabled={deleteAction.pending()}
                      onPress={() => {
                        inspectedId.set("");
                        void confirmThen(
                          t("settings.secrets.deleteTitle", { name: r().name }),
                          t("settings.secrets.deleteDesc"),
                          t("settings.secrets.deleteConfirm"),
                          () =>
                            deleteAction.run(() => removeSecretResult(r().id), {
                              key: r().id,
                              fallbackError: t("settings.secrets.deleteFailed"),
                            }),
                        );
                      }}
                    />
                    <MacButton
                      testID="secret-change"
                     
                      label={t("settings.secrets.replaceValue")}
                      onPress={() => {
                        inspectedId.set("");
                        secretBeingChanged.set({ id: r().id, name: r().name });
                      }}
                    />
                  </View>
                </View>
              </NativePopover>
            );
          }}
        </Each>
      </SettingsGroup>
      <InlineErrorSlot
        compact
        slotHeight={40}
        slotTestID="secrets-action-error-slot"
        testID="secrets-action-error"
        message={deleteAction.error()}
        onDismiss={deleteAction.clearError}
      />
    </View>
  );
}

