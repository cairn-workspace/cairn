import { Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import { accountVendorSignsInOncePerRunner } from "../../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../../api/types";
import { t } from "../../i18n";
import {
  accountQuotaBodyModel,
  accountTitle,
  canSignIn,
  QUOTA_ROW_HEIGHT_PX,
  type AccountQuotaSlot,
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

function QuotaSkeletonColumns(props: { barWidth: number }) {
  return (
    <View class="shrink-0 flex-row items-center gap-2">
      <Skeleton width={props.barWidth} height={6} radius={3} />
      <View class="w-[42px] shrink-0 items-end justify-center">
        <Skeleton width={24} height={7} radius={3.5} />
      </View>
      <View class="w-[54px] shrink-0 items-end justify-center">
        <Skeleton width={38} height={7} radius={3.5} />
      </View>
    </View>
  );
}

export function QuotaSyncingBlock(props: {
  accountId: string;
  barWidth?: number;
  gapClass?: string;
  rows?: number;
  testID?: string;
}) {
  const width = () => props.barWidth ?? 64;
  const rowIndices = () => Array.from({ length: props.rows ?? 2 }, (_, i) => i);
  return (
    <View
      testID={props.testID ?? `account-quota-syncing-${props.accountId}`}
      role="status"
      accessibilityLabel={t("accountParts.quotaSyncing")}
      class={`flex-col ${props.gapClass ?? ""}`}
    >
      <Each of={rowIndices()} key={(r) => r}>
        {(idx) => (
          <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
            <If when={idx() === 0}>
              <View
                testID={`account-quota-pending-${props.accountId}`}
                class="min-w-0 flex-1 flex-row items-center gap-1.5"
              >
                <Spinner size={11} />
                <ShimmerText class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {t("accountParts.quotaSyncing")}
                </ShimmerText>
              </View>
            </If>
            <If when={idx() !== 0}>
              <View class="min-w-0 flex-1 flex-row items-center">
                <Skeleton width={34} height={7} radius={3.5} />
              </View>
            </If>
            <QuotaSkeletonColumns barWidth={width()} />
          </View>
        )}
      </Each>
    </View>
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
    return props.line.left >= 100 ? t("accountParts.quotaFull") : "—";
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

function QuotaPlaceholderRow(props: {
  label: string;
  barWidth?: number;
  labelTestID?: string;
  valueTestID?: string;
}) {
  const width = () => props.barWidth ?? 64;
  return (
    <View class="flex-row shrink-0 items-center gap-2" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
      <Text
        testID={props.labelTestID}
        class="min-w-0 flex-1 text-[11px] text-muted-foreground"
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
      <View class="flex-row shrink-0 items-center gap-2">
        <View class="h-1.5 shrink-0 rounded-full bg-foreground/[0.09]" style={{ width: width() }} />
        <Text
          testID={props.valueTestID}
          class="w-[42px] shrink-0 text-right font-mono text-[11px] text-muted-foreground"
          style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
        >
          {"—"}
        </Text>
        <View class="w-[54px] shrink-0 items-end justify-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
          <Text class="text-right font-mono text-[11px] text-muted-foreground/60" style={{ numberOfLines: 1 }}>
            {"—"}
          </Text>
        </View>
      </View>
    </View>
  );
}

function AccountQuotaRowSlot(props: {
  slot: AccountQuotaSlot;
  index: number;
  accountId: string;
  barWidth?: number;
}) {
  const line = () => {
    const s = props.slot;
    return s.kind === "line" ? s.line : null;
  };
  const placeholderLabel = () => {
    const s = props.slot;
    return s.kind === "placeholder" ? s.label : null;
  };
  return (
    <View
      testID={`account-quota-slot-${props.index}-${props.accountId}`}
      class="shrink-0"
      style={{ height: QUOTA_ROW_HEIGHT_PX }}
    >
      <If when={line()}>
        {(l) => (
          <QuotaRow
            line={l()}
            barWidth={props.barWidth}
            labelTestID={`account-quota-label-${props.index}-${props.accountId}`}
            valueTestID={`account-quota-value-${props.index}-${props.accountId}`}
          />
        )}
      </If>
      <If when={placeholderLabel()}>
        {(label) => (
          <QuotaPlaceholderRow
            label={label()}
            barWidth={props.barWidth}
            labelTestID={`account-quota-label-${props.index}-${props.accountId}`}
            valueTestID={`account-quota-value-${props.index}-${props.accountId}`}
          />
        )}
      </If>
    </View>
  );
}


export function activeDoubaoWebQuotaLogin(opts: { hostId: string; accountId?: string }) {
  const current = accountLogin();
  if (
    !current ||
    current.hostId !== opts.hostId ||
    current.vendor !== "doubao" ||
    current.mode !== "web_quota"
  ) {
    return null;
  }
  if (opts.accountId && current.accountId && current.accountId !== opts.accountId) return null;
  return current;
}

export async function beginDoubaoWebQuotaSync(opts: {
  hostId: string;
  hostName: string;
  accountId?: string;
  label?: string;
  window?: LoginSheetWindow;
}): Promise<FallibleOutcome> {
  const window = opts.window ?? "settings";
  const current = accountLogin();
  if (
    current &&
    current.window === window &&
    current.hostId === opts.hostId &&
    current.vendor === "doubao" &&
    current.mode === "web_quota" &&
    (current.status.state === "starting" || current.status.state === "scan")
  ) {
    return { ok: true };
  }
  await beginAccountLogin({
    hostId: opts.hostId,
    hostName: opts.hostName,
    vendor: "doubao",
    window,
    mode: "web_quota",
    ...(opts.accountId !== undefined ? { accountId: opts.accountId } : {}),
    ...(opts.label !== undefined ? { label: opts.label } : {}),
  });
  const after = accountLogin();
  if (
    after &&
    after.hostId === opts.hostId &&
    after.vendor === "doubao" &&
    after.mode === "web_quota" &&
    after.status.state === "failed"
  ) {
    return { ok: false, error: after.status.error || t("accountParts.quotaWebFailed") };
  }
  return { ok: true };
}

function extraRowIndices(count: number): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => i);
}

export function AccountQuotaBodyContent(props: {
  account: MachineAccountEntry;
  accountId: string;
  vendor: string;
  hostId: string;
  hostName: string;
  hostOnline?: boolean;
  supportsQuota?: boolean;
  barWidth?: number;
  gapClass?: string;
  window?: LoginSheetWindow;
}) {
  const webLoginAction = useFallibleAction({ resetOn: () => [props.hostId, props.accountId] });
  const hostOnline = () => {
    if (props.hostOnline !== undefined) return props.hostOnline;
    if (props.hostId === SERVER_HOST_ID) return true;
    const found = bootstrapData()?.machines.find((m) => m.id === props.hostId);
    return found ? found.online !== false : true;
  };
  const doubaoActive = () =>
    props.vendor === "doubao"
      ? activeDoubaoWebQuotaLogin({ hostId: props.hostId, accountId: props.accountId })
      : null;
  const doubaoState = () => doubaoActive()?.status.state ?? null;
  const doubaoStarting = () => doubaoState() === "starting";
  const doubaoScanning = () => doubaoState() === "scan";
  const doubaoBusy = () => webLoginAction.pending() || doubaoStarting() || doubaoScanning();
  const doubaoActionLabel = () =>
    doubaoScanning()
      ? t("accountParts.quotaWebWaiting")
      : doubaoBusy()
        ? t("accountParts.quotaWebFetching")
        : t("accountParts.quotaWebAction");
  const startDoubaoWebSync = () => {
    if (doubaoBusy() || !hostOnline()) return;
    void webLoginAction.run(
      () =>
        beginDoubaoWebQuotaSync({
          hostId: props.hostId,
          hostName: props.hostName,
          accountId: props.accountId,
          label: accountTitle(props.account),
          window: props.window ?? "settings",
        }),
      { fallbackError: t("accountParts.quotaWebFailed") },
    );
  };
  const model = () =>
    accountQuotaBodyModel(props.account, props.supportsQuota ?? true, Date.now(), props.vendor);
  const kind = () => model().kind;
  const slotItems = () => {
    const m = model();
    if (m.kind !== "rows") return [];
    // Key by fixed semantic slot index, never by line id: rows update in place.
    return m.slots.map((slot, index) => ({ index, slot }));
  };
  const slotCount = () => {
    const m = model();
    return m.kind === "rows" ? m.slots.length : m.slotCount;
  };
  const noticeText = () => {
    const m = model();
    if (m.kind !== "notice") return "";
    if (m.noticeKind === "cooldown") {
      return t("accountParts.quotaCooldown", { seconds: m.retryAfterSec ?? 0 });
    }
    if (m.noticeKind === "failed") return t("accountParts.quotaSyncFailed");
    if (m.noticeKind === "webAuth") return t("accountParts.quotaWebAuth");
    return t("accountParts.quotaIdle");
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

  return (
    <NativeTooltip text={tooltipText()} disabled={tooltipText() === ""}>
      <View class="flex-col" style={{ height: "100%" }}>
        <If when={kind() === "rows"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <Each of={slotItems()} key={(item) => item.index}>
              {(item) => (
                <AccountQuotaRowSlot
                  slot={item().slot}
                  index={item().index}
                  accountId={props.accountId}
                  barWidth={props.barWidth}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={kind() === "syncing"}>
          <QuotaSyncingBlock
            accountId={props.accountId}
            barWidth={props.barWidth}
            gapClass={props.gapClass}
            rows={slotCount()}
          />
        </If>
        <If when={kind() === "notice"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <View
              class="flex-row shrink-0 items-center justify-between gap-1.5"
              style={{ height: QUOTA_ROW_HEIGHT_PX }}
            >
              <Text
                testID={`account-quota-notice-${props.accountId}`}
                class="min-w-0 flex-1 text-[11px] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {noticeText()}
              </Text>
              <If when={props.vendor === "doubao"}>
                <Button
                  testID={`account-quota-web-login-${props.accountId}`}
                  disabled={doubaoBusy() || !hostOnline()}
                  onPress={startDoubaoWebSync}
                  class={`shrink-0 flex-row items-center gap-1 rounded-[4px] px-1 ${
                    doubaoBusy() || !hostOnline() ? "opacity-60" : "hover:bg-foreground/[0.055]"
                  }`}
                  style={{ height: QUOTA_ROW_HEIGHT_PX }}
                >
                  <If when={doubaoBusy()}>
                    <View testID={`account-quota-web-spinner-${props.accountId}`}>
                      <Spinner size={10} />
                    </View>
                  </If>
                  <Text class="text-[11px] text-primary" style={{ numberOfLines: 1 }}>
                    {doubaoActionLabel()}
                  </Text>
                </Button>
              </If>
            </View>
            <If when={props.vendor === "doubao"}>
              <InlineErrorSlot
                compact
                slotHeight={36}
                slotTestID={`account-quota-web-error-slot-${props.accountId}`}
                testID={`account-quota-web-error-${props.accountId}`}
                message={webLoginAction.error()}
                onRetry={startDoubaoWebSync}
                onDismiss={webLoginAction.clearError}
              />
            </If>
            <Each of={extraRowIndices(Math.max(0, slotCount() - 1))} key={(i) => i}>
              {() => <View class="shrink-0" style={{ height: QUOTA_ROW_HEIGHT_PX }} />}
            </Each>
          </View>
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
            <Each of={extraRowIndices(slotCount() - 2)} key={(i) => i}>
              {() => <View class="shrink-0" style={{ height: QUOTA_ROW_HEIGHT_PX }} />}
            </Each>
          </View>
        </If>
        <If when={kind() === "unsupported"}>
          <View class={`flex-col ${props.gapClass ?? ""}`}>
            <View class="flex-row shrink-0 items-center" style={{ height: QUOTA_ROW_HEIGHT_PX }}>
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t("models.quotaUnsupported")}
              </Text>
            </View>
            <Each of={extraRowIndices(slotCount() - 1)} key={(i) => i}>
              {() => <View class="shrink-0" style={{ height: QUOTA_ROW_HEIGHT_PX }} />}
            </Each>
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
