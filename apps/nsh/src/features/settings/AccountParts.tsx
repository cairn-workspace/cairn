import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { accountVendorSignsInOncePerRunner } from "../../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../../api/types";
import { t } from "../../i18n";
import {
  accountDisplay,
  accountQuotaBodyModel,
  accountTitle,
  canSignIn,
  QUOTA_ROW_HEIGHT_PX,
  type QuotaLine,
  removeAccountDescriptionKey,
  selectAccountDisplayHosts,
  selectOnlineAccountHosts,
  selectRunnerAccountHosts,
} from "../../lib/accounts";
import { deviceName, providerName } from "../../lib/format";
import { formatAccountIdentity } from "../../lib/format-account-identity";
import { ClippedText } from "../../ui/clipped-text";
import { type FallibleOutcome, useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { MacButton } from "../../ui/primitives";
import { ShimmerText, Skeleton, Spinner } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import {
  accountLogin,
  beginAccountLogin,
  bootstrapData,
  dropMachineAccount,
  type LoginSheetWindow,
  SERVER_HOST_ID,
  serverAccountHost,
} from "../../store/app-store";

export const hostTitle = (host: CairnMachine) =>
  host.id === SERVER_HOST_ID ? t("addProvider.webLogin") : deviceName(host);

export function accountHosts(): CairnMachine[] {
  return selectRunnerAccountHosts(bootstrapData()?.machines, SERVER_HOST_ID);
}

export function onlineAccountHosts(): CairnMachine[] {
  return selectOnlineAccountHosts(bootstrapData()?.machines, SERVER_HOST_ID);
}

export function webOAuthHost(vendor: string): CairnMachine | null {
  const server = serverAccountHost();
  if (!server || !canSignIn(server, vendor)) return null;
  return server;
}

export function accountDisplayHosts(): CairnMachine[] {
  return selectAccountDisplayHosts(bootstrapData()?.machines, serverAccountHost(), SERVER_HOST_ID);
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
    description:
      removeAccountDescriptionKey(vendor, account) === "accountParts.removeDescriptionHostLogin"
        ? t("accountParts.removeDescriptionHostLogin", { host: hostTitle(host), provider: providerName(vendor) })
        : t("accountParts.removeDescriptionLocal", { host: hostTitle(host) }),
    actions: [
      { id: "cancel", label: t("accountParts.cancel"), role: "cancel" },
      { id: "remove", label: t("accountParts.remove"), role: "destructive" },
    ],
  });
  if (answer.action === "remove") await dropMachineAccount(host.id, vendor, account.id, name);
}

export function AccountStatusTag(props: { label: string; testID?: string }) {
  return (
    <Text
      testID={props.testID}
      class="h-4 shrink-0 rounded-[5px] bg-status-waiting-soft px-1.5 text-[11px] leading-[16px] text-status-waiting"
      style={{ borderCurve: "continuous", numberOfLines: 1 }}
    >
      {props.label}
    </Text>
  );
}

export function QuotaRow(props: {
  line: QuotaLine;
  barWidth?: number;
  labelTestID?: string;
  valueTestID?: string;
}) {
  const width = () => props.barWidth ?? 64;
  const resetLabel = () => {
    if (props.line.reset) return props.line.reset;
    return props.line.left >= 100 ? t("accountParts.quotaFull") : "";
  };
  const resetTooltip = () => {
    if (props.line.reset) return props.line.resetTitle;
    return props.line.left >= 100 ? t("accountParts.quotaFullHint") : "";
  };
  return (
    <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
      <Text
        testID={props.labelTestID}
        class="min-w-0 flex-1 text-[11px] text-muted-foreground"
        style={{ numberOfLines: 1 }}
      >
        {props.line.label}
      </Text>
      <View class="flex-row shrink-0 items-center gap-2">
        <View class="h-1.5 shrink-0 overflow-hidden rounded-full bg-foreground/[0.09]" style={{ width: width() }}>
          <View
            style={{ width: (width() * props.line.left) / 100 }}
            class={`h-1.5 rounded-full ${props.line.left < 15 ? "bg-status-waiting" : "bg-primary"}`}
          />
        </View>
        <Text
          testID={props.valueTestID}
          class="w-[42px] shrink-0 text-right font-mono text-[11px] text-foreground"
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {t("accountParts.quotaLeft", { left: props.line.leftText })}
        </Text>
        <View class="w-[54px] shrink-0 items-end justify-center">
          <NativeTooltip text={resetTooltip()} disabled={!resetTooltip()}>
            <Text
              class={`text-right text-[11px] ${props.line.reset ? "font-mono text-muted-foreground" : "text-muted-foreground/75"}`}
              style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
            >
              {resetLabel()}
            </Text>
          </NativeTooltip>
        </View>
      </View>
    </View>
  );
}

export function AccountQuotaBodyContent(props: {
  account: MachineAccountEntry;
  vendor: string;
  hostId: string;
  hostName: string;
  barWidth?: number;
  boxClass?: string;
  gapClass?: string;
  window?: LoginSheetWindow;
}) {
  const model = () => accountQuotaBodyModel(props.account, accountDisplay(props.account, props.vendor).supportsQuota);
  const rows = () => {
    const m = model();
    return m.kind === "rows" ? m.rows.map((line, index) => ({ index, line })) : [];
  };
  const tooltipText = () => {
    const m = model();
    if (m.kind !== "rows") return "";
    return m.all
      .map(
        (l) =>
          `${l.label}: ${t("accountParts.quotaLeft", { left: l.leftText })}${l.reset ? ` · ${l.reset}` : ""}`,
      )
      .join("\n");
  };
  const relogin = () => {
    void beginAccountLogin({
      hostId: props.hostId,
      hostName: props.hostName,
      vendor: props.vendor,
      window: props.window ?? "settings",
      accountId: props.account.id,
    });
  };

  return (
    <If when={model().kind !== "none"}>
      <View testID={`account-quota-body-${props.account.id}`} class={`flex-col ${props.boxClass ?? ""}`}>
        <NativeTooltip text={tooltipText()} disabled={tooltipText() === ""}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <Each of={rows()} key={(row) => row.index}>
              {(row) => (
                <View
                  testID={`account-quota-slot-${row().index}-${props.account.id}`}
                  class="shrink-0"
                  style={{ height: QUOTA_ROW_HEIGHT_PX }}
                >
                  <QuotaRow
                    line={row().line}
                    barWidth={props.barWidth}
                    labelTestID={`account-quota-label-${row().index}-${props.account.id}`}
                    valueTestID={`account-quota-value-${row().index}-${props.account.id}`}
                  />
                </View>
              )}
            </Each>
            <If when={model().kind === "auth"}>
              <View class="flex-row shrink-0 items-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
                <Button
                  testID={`account-quota-relogin-${props.account.id}`}
                  onPress={relogin}
                  class="shrink-0 flex-row items-center rounded-[4px] px-1.5 -ml-1.5 hover:bg-foreground/[0.055]"
                  style={{ height: QUOTA_ROW_HEIGHT_PX }}
                >
                  <Text class="text-[11px] text-primary" style={{ numberOfLines: 1 }}>
                    {t("models.actionRelogin")}
                  </Text>
                </Button>
              </View>
            </If>
          </View>
        </NativeTooltip>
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
      <InlineErrorSlot
        compact
        slotHeight={36}
        testID={`account-import-error-${props.host.id}-${props.vendor}`}
        message={importAction.error()}
        onDismiss={importAction.clearError}
      />
    </View>
  );
}
