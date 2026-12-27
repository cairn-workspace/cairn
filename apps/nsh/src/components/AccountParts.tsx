import { Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { accountVendorSignsInOncePerRunner } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../api/types";
import { t } from "../i18n";
import { accountTitle, canSignIn, type QuotaLine } from "../lib/accounts";
import { deviceName, providerName } from "../lib/format";
import { formatAccountIdentity } from "../lib/format-account-identity";
import { ClippedText } from "../ui/clipped-text";
import { useFallibleAction } from "../ui/fallible-action";
import { InlineActionFeedback, InlineError } from "../ui/feedback";
import { Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import { Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import {
  accountLogin,
  beginAccountLogin,
  bootstrapData,
  dropMachineAccount,
  type LoginSheetWindow,
  quotaPending,
  refreshAccountQuota,
  SERVER_HOST_ID,
  serverAccountHost,
} from "../store/app-store";

export const hostTitle = (host: CairnMachine) =>
  host.id === SERVER_HOST_ID ? t("addProvider.webLogin") : deviceName(host);

export function accountHosts(): CairnMachine[] {
  return (bootstrapData()?.machines ?? []).filter((host) => host.id !== SERVER_HOST_ID);
}

export function onlineAccountHosts(): CairnMachine[] {
  return accountHosts().filter((host) => Boolean(host.online));
}

export function webOAuthHost(vendor: string): CairnMachine | null {
  const server = serverAccountHost();
  if (!server || !canSignIn(server, vendor)) return null;
  return server;
}

export function accountDisplayHosts(): CairnMachine[] {
  const server = serverAccountHost();
  const hasServerAccounts =
    server !== null &&
    Object.values(server.capabilities?.accounts ?? {}).some((slot) => Boolean(slot && slot.accounts.length > 0));
  return [...accountHosts(), ...(hasServerAccounts && server ? [server] : [])];
}

export function signInItems(vendor: string, window: LoginSheetWindow, onStart?: () => void) {
  const deviceItems = accountHosts()
    .filter((host) => host.capabilities?.accounts?.[vendor])
    .map((host) => ({
      label: `${deviceName(host)}${host.online ? "" : t("accountParts.hostOfflineSuffix")}`,
      disabled: !canSignIn(host, vendor),
      onSelect: () => {
        onStart?.();
        void addAccount(host, vendor, window);
      },
    }));
  const webHost = webOAuthHost(vendor);
  if (!webHost) return deviceItems;
  return [
    ...deviceItems,
    {
      label: t("addProvider.webLogin"),
      disabled: false,
      onSelect: () => {
        onStart?.();
        void addAccount(webHost, vendor, window);
      },
    },
  ];
}

export async function addAccount(host: CairnMachine, vendor: string, window: LoginSheetWindow) {
  const slot = host.capabilities?.accounts?.[vendor];
  const held = slot?.accounts?.[0];
  const target = { hostId: host.id, hostName: hostTitle(host), vendor, window };
  if (slot?.detected) return beginAccountLogin({ ...target, mode: "import" });
  if (!held || !accountVendorSignsInOncePerRunner(vendor)) return beginAccountLogin(target);
  const answer = await AlertDialog.show({
    title: t("accountParts.replaceTitle", { provider: providerName(vendor) }),
    description: t("accountParts.replaceDescription", {
      host: hostTitle(host),
      provider: providerName(vendor),
      held: accountTitle(held),
    }),
    actions: [
      { id: "cancel", label: t("accountParts.cancel"), role: "cancel" },
      { id: "replace", label: t("accountParts.replace"), role: "destructive" },
    ],
  });
  if (answer.action === "replace") return beginAccountLogin({ ...target, mode: "replace" });
}

export async function removeAccount(host: CairnMachine, vendor: string, account: MachineAccountEntry) {
  const name = accountTitle(account);
  const answer = await AlertDialog.show({
    title: t("accountParts.removeTitle", { host: hostTitle(host), name }),
    description: account.hostLogin
      ? t("accountParts.removeDescriptionHostLogin", { host: hostTitle(host), provider: providerName(vendor) })
      : t("accountParts.removeDescriptionLocal", { host: hostTitle(host) }),
    actions: [
      { id: "cancel", label: t("accountParts.cancel"), role: "cancel" },
      { id: "remove", label: t("accountParts.remove"), role: "destructive" },
    ],
  });
  if (answer.action === "remove") await dropMachineAccount(host.id, vendor, account.id, name);
}

export function QuotaPending(props: { accountId: string }) {
  return (
    <If when={quotaPending().has(props.accountId)}>
      <View testID={`account-quota-pending-${props.accountId}`} role="status" class="h-[18px] flex-row items-center gap-1.5">
        <Spinner size={11} />
        <Text class="text-[11px] text-muted-foreground">{t("accountParts.quotaPending")}</Text>
      </View>
    </If>
  );
}

export function QuotaRow(props: { line: QuotaLine; barWidth?: number }) {
  const width = () => props.barWidth ?? 64;
  return (
    <View class="h-[18px] flex-row items-center gap-2">
      <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.line.label}
      </Text>
      <View class="h-1.5 overflow-hidden rounded-full bg-foreground/[0.09]" style={{ width: width() }}>
        <View
          style={{ width: (width() * props.line.left) / 100 }}
          class={`h-1.5 rounded-full ${props.line.left < 15 ? "bg-status-waiting" : "bg-primary"}`}
        />
      </View>
      <Text class="w-[46px] shrink-0 text-right font-mono text-[11px] text-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
        {t("accountParts.quotaLeft", { left: props.line.leftText })}
      </Text>
      <View class="w-[58px] shrink-0 items-end justify-center">
        <If when={props.line.reset}>
          {(resetText) => (
            <NativeTooltip text={props.line.resetTitle} disabled={!props.line.resetTitle}>
              <Text
                class="text-right font-mono text-[11px] text-muted-foreground"
                style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
              >
                {resetText()}
              </Text>
            </NativeTooltip>
          )}
        </If>
      </View>
    </View>
  );
}

export function hasRemainingCachedQuota(quotas: readonly QuotaLine[]): boolean {
  return quotas.some((line) => line.left > 0);
}

export function AccountQuotaMetaRow(props: {
  host: CairnMachine;
  vendor: string;
  account: MachineAccountEntry;
  quotas: QuotaLine[];
  supportsQuota: boolean;
  compact?: boolean;
}) {
  const refreshAction = useFallibleAction({
    resetOn: () => `${props.host.id}:${props.vendor}:${props.account.id}`,
  });

  const runRefresh = () => {
    if (!props.host.online) return;
    void refreshAction.run(
      () => refreshAccountQuota(props.host.id, props.vendor, props.account.id),
      { fallbackError: t("accountParts.quotaRefreshFailed") },
    );
  };

  const isLoading = () => refreshAction.pending() || quotaPending().has(props.account.id);

  return (
    <If when={props.supportsQuota || props.quotas.length > 0}>
      <View testID={`account-quota-meta-${props.account.id}`} class="gap-1 pt-0.5">
        <View class="min-h-[24px] flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <If when={isLoading()}>
              <View
                testID={`account-quota-pending-${props.account.id}`}
                role="status"
                class="h-[18px] flex-row items-center gap-1.5"
              >
                <Spinner size={11} />
                <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {t("accountParts.quotaRefreshing")}
                </Text>
              </View>
            </If>
            <If when={!isLoading() && props.quotas.length === 0}>
              <Text
                testID={`account-quota-unchecked-${props.account.id}`}
                class="text-[11px] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {t("accountParts.quotaUnchecked")}
              </Text>
            </If>
            <If when={!isLoading() && props.quotas.length > 0 && refreshAction.succeeded() && Boolean(refreshAction.successMessage())}>
              <View
                testID={`account-quota-success-${props.account.id}`}
                role="status"
                class="h-[18px] flex-row items-center gap-1"
              >
                <Icon name="check" size={12} tone="accent" />
                <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {refreshAction.successMessage()}
                </Text>
              </View>
            </If>
          </View>
          <MacButton
            testID={`account-quota-refresh-${props.account.id}`}
            label={t("accountParts.quotaRefresh")}
            busy={refreshAction.pending()}
            disabled={!props.host.online || refreshAction.pending()}
            class="w-[68px] shrink-0 justify-center"
            onPress={runRefresh}
          />
        </View>
        <InlineActionFeedback
          testID={`account-quota-feedback-${props.account.id}`}
          pending={false}
          error={refreshAction.error()}
          onRetry={runRefresh}
          onDismiss={refreshAction.clearError}
          compact={props.compact}
        />
      </View>
    </If>
  );
}

export function DetectedAccountImportRow(props: {
  host: CairnMachine;
  vendor: string;
  identity?: string;
  window?: LoginSheetWindow;
  onImport?: (host: CairnMachine, vendor: string, window: LoginSheetWindow) => Promise<void>;
}) {
  const importAction = useFallibleAction();

  const runImport = () => {
    if (!props.host.online) return;
    void importAction.run(
      async () => {
        const action = props.onImport ?? addAccount;
        await action(props.host, props.vendor, props.window ?? "settings");
        const current = accountLogin();
        if (
          current &&
          current.hostId === props.host.id &&
          current.vendor === props.vendor &&
          current.status.state === "failed"
        ) {
          return { ok: false, error: current.status.error || t("models.importFailed") };
        }
        return { ok: true };
      },
      { fallbackError: t("models.importFailed") },
    );
  };

  const label = () =>
    importAction.pending()
      ? t("models.importing")
      : importAction.error() !== null
        ? t("accountLogin.confirmRetry")
        : t("models.import");

  return (
    <View>
      <View class="min-h-[38px] flex-row items-center gap-2">
        <ClippedText
          class="text-[13px] text-foreground"
          boxClass="flex-1"
          text={formatAccountIdentity(props.identity) ?? t("models.detectedLogin")}
        />
        <MacButton
          testID={`account-import-${props.host.id}-${props.vendor}`}
          label={label()}
          busy={importAction.pending()}
          disabled={!props.host.online || importAction.pending()}
          class="w-[96px] shrink-0 justify-center"
          onPress={runImport}
        />
      </View>
      <View class="h-[36px] justify-center">
        <If when={importAction.error()}>
          {(message) => (
            <InlineError
              compact
              testID={`account-import-error-${props.host.id}-${props.vendor}`}
              message={message()}
              onDismiss={importAction.clearError}
            />
          )}
        </If>
      </View>
    </View>
  );
}
