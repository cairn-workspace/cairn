import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { accountVendorSignsInOncePerRunner } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../api/types";
import { t } from "../i18n";
import {
  accountQuotaBodyModel,
  accountTitle,
  canSignIn,
  QUOTA_ROW_HEIGHT_PX,
  type QuotaLine,
} from "../lib/accounts";
import { deviceName, providerName } from "../lib/format";
import { formatAccountIdentity } from "../lib/format-account-identity";
import { ClippedText } from "../ui/clipped-text";
import { useFallibleAction } from "../ui/fallible-action";
import { InlineError } from "../ui/feedback";
import { MacButton } from "../ui/primitives";
import { ShimmerText, Skeleton, Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import {
  accountLogin,
  beginAccountLogin,
  bootstrapData,
  dropMachineAccount,
  type LoginSheetWindow,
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

function QuotaSkeletonColumns(props: { barWidth: number }) {
  return (
    <>
      <Skeleton width={props.barWidth} height={6} radius={3} />
      <View class="w-[46px] shrink-0 items-end justify-center">
        <Skeleton width={24} height={7} radius={3.5} />
      </View>
      <View class="w-[58px] shrink-0 items-end justify-center">
        <Skeleton width={42} height={7} radius={3.5} />
      </View>
    </>
  );
}

export function QuotaSyncingBlock(props: { accountId: string; barWidth?: number; gapClass?: string; testID?: string }) {
  const width = () => props.barWidth ?? 64;
  return (
    <View
      testID={props.testID ?? `account-quota-syncing-${props.accountId}`}
      role="status"
      accessibilityLabel={t("accountParts.quotaSyncing")}
      class={`flex-col ${props.gapClass ?? ""}`}
    >
      <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
        <View testID={`account-quota-pending-${props.accountId}`} class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Spinner size={11} />
          <ShimmerText class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {t("accountParts.quotaSyncing")}
          </ShimmerText>
        </View>
        <QuotaSkeletonColumns barWidth={width()} />
      </View>
      <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
        <View class="min-w-0 flex-1 flex-row items-center">
          <Skeleton width={34} height={7} radius={3.5} />
        </View>
        <QuotaSkeletonColumns barWidth={width()} />
      </View>
    </View>
  );
}

export function QuotaRow(props: { line: QuotaLine; barWidth?: number }) {
  const width = () => props.barWidth ?? 64;
  return (
    <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
      <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.line.label}
      </Text>
      <View class="h-1.5 shrink-0 overflow-hidden rounded-full bg-foreground/[0.09]" style={{ width: width() }}>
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

export function AccountQuotaBodyContent(props: {
  account: MachineAccountEntry;
  accountId: string;
  vendor: string;
  hostId: string;
  hostName: string;
  supportsQuota?: boolean;
  barWidth?: number;
  gapClass?: string;
  window?: LoginSheetWindow;
}) {
  const model = () => accountQuotaBodyModel(props.account, props.supportsQuota ?? true);
  const kind = () => model().kind;
  const rowsModel = () => {
    const m = model();
    return m.kind === "rows" ? m : null;
  };
  const tooltipText = () => {
    const m = model();
    if (m.kind !== "rows") return "";
    return m.allLines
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
      accountId: props.accountId,
    });
  };
  const slotLine = (index: 0 | 1): QuotaLine | undefined => {
    const m = rowsModel();
    if (!m) return undefined;
    const slot = index === 0 ? m.slot0 : m.slot1;
    return slot.kind === "line" ? slot.line : undefined;
  };

  return (
    <NativeTooltip text={tooltipText()} disabled={tooltipText() === ""}>
      <View class="flex-col">
        <If when={kind() === "rows"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <If when={slotLine(0)}>
              {(line) => (
                <View testID={`account-quota-slot-0-${props.accountId}`}>
                  <QuotaRow line={line()} barWidth={props.barWidth} />
                </View>
              )}
            </If>
            <If when={slotLine(0) === undefined}>
              <View
                testID={`account-quota-slot-empty-0-${props.accountId}`}
                class="shrink-0"
                style={{ height: QUOTA_ROW_HEIGHT_PX }}
              />
            </If>
            <If when={slotLine(1)}>
              {(line) => (
                <View testID={`account-quota-slot-1-${props.accountId}`}>
                  <QuotaRow line={line()} barWidth={props.barWidth} />
                </View>
              )}
            </If>
            <If when={slotLine(1) === undefined}>
              <View
                testID={`account-quota-slot-empty-1-${props.accountId}`}
                class="shrink-0"
                style={{ height: QUOTA_ROW_HEIGHT_PX }}
              />
            </If>
          </View>
        </If>
        <If when={kind() === "syncing"}>
          <QuotaSyncingBlock
            accountId={props.accountId}
            barWidth={props.barWidth}
            gapClass={props.gapClass}
          />
        </If>
        <If when={kind() === "auth"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <View class="flex-row shrink-0 items-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
              <Button
                testID={`account-quota-relogin-${props.accountId}`}
                onPress={relogin}
                class="shrink-0 flex-row items-center rounded-[4px] px-1.5 -ml-1.5 hover:bg-foreground/[0.055]"
                style={{ height: QUOTA_ROW_HEIGHT_PX }}
              >
                <Text class="text-[11px] text-primary" style={{ numberOfLines: 1 }}>
                  {t("models.actionRelogin")}
                </Text>
              </Button>
            </View>
            <View class="flex-row shrink-0 items-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t("accountParts.quotaReauthHint")}
              </Text>
            </View>
          </View>
        </If>
        <If when={kind() === "unsupported"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <View class="flex-row shrink-0 items-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t("models.quotaUnsupported")}
              </Text>
            </View>
            <View class="shrink-0" style={{ height: QUOTA_ROW_HEIGHT_PX }} />
          </View>
        </If>
      </View>
    </NativeTooltip>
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
