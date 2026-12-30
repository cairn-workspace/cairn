import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { ACCOUNT_VENDORS, type AccountVendor } from "../../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine } from "../../api/types";
import { canUseThisComputer } from "../../api/this-computer";
import { t } from "../../i18n";
import { canSignIn, sourceOfVendor } from "../../lib/accounts";
import { deviceName, providerName } from "../../lib/format";
import { formatAccountIdentity } from "../../lib/format-account-identity";
import { resolveMachineCollectionState, resolveSubscriptionAccountsState } from "../../lib/async-list-state";
import {
  beginAccountLogin,
  bootstrapData,
  connectionState,
  hostConfig,
  hostTrayState,
  importDetectedAccounts,
  importingAccounts,
  localHostBridgeActive,
  type LoginSheetWindow,
  openSettings,
  selfMachineId,
  SERVER_HOST_ID,
  toggleLocalRunner,
  togglingLocalRunner,
  useThisComputer,
} from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineActionFeedback } from "../../ui/feedback";
import { FoldChevron } from "../../ui/fold-chevron";
import { Icon, MachineMark, SourceMark } from "../../ui/icons";
import { LoadingLine } from "../../ui/loading";
import { MacButton, SegmentedControl } from "../../ui/primitives";
import { FILL } from "../../ui/surface-tokens";
import { addAccount, onlineAccountHosts, webOAuthHost } from "./AccountParts";

export interface DetectedVendorItem {
  vendor: AccountVendor;
  identity: string | null;
}

export interface ReadyVendorItem {
  vendor: AccountVendor;
  hasCli: boolean;
  webOnly: boolean;
}

export function detectedVendorsOnHost(host: CairnMachine | null): DetectedVendorItem[] {
  if (!host || !host.online) return [];
  const accounts = host.capabilities?.accounts;
  if (!accounts) return [];
  const items: DetectedVendorItem[] = [];
  for (const vendor of ACCOUNT_VENDORS) {
    const slot = accounts[vendor];
    if (slot?.detected) {
      items.push({ vendor, identity: slot.detected.identity?.trim() || null });
    }
  }
  return items;
}

export function partitionSubscriptionVendors(host: CairnMachine | null): {
  detected: DetectedVendorItem[];
  ready: ReadyVendorItem[];
  unavailable: AccountVendor[];
} {
  const detected = detectedVendorsOnHost(host);
  const detectedSet = new Set<string>(detected.map((d) => d.vendor));
  const cliReady: ReadyVendorItem[] = [];
  const webOnlyReady: ReadyVendorItem[] = [];
  const unavailable: AccountVendor[] = [];
  for (const vendor of ACCOUNT_VENDORS) {
    if (detectedSet.has(vendor)) continue;
    const hasCli = Boolean(host && canSignIn(host, vendor));
    const hasWeb = webOAuthHost(vendor) !== null;
    if (hasCli) {
      cliReady.push({ vendor, hasCli: true, webOnly: false });
    } else if (hasWeb) {
      webOnlyReady.push({ vendor, hasCli: false, webOnly: true });
    } else {
      unavailable.push(vendor);
    }
  }
  return {
    detected,
    ready: [...cliReady, ...webOnlyReady],
    unavailable,
  };
}

export function defaultOnlineMachine(machines: readonly CairnMachine[]): CairnMachine | null {
  if (machines.length === 0) return null;
  const selfId = selfMachineId();
  if (selfId) {
    const own = machines.find((m) => m.id === selfId);
    if (own) return own;
  }
  return machines.find((m) => detectedVendorsOnHost(m).length > 0) ?? machines[0];
}

function pairItems<T>(items: readonly T[]): [T, T | null][] {
  const rows: [T, T | null][] = [];
  for (let i = 0; i < items.length; i += 2) {
    rows.push([items[i]!, items[i + 1] ?? null]);
  }
  return rows;
}

function MachineSelectorBar(props: {
  machines: readonly CairnMachine[];
  active: CairnMachine;
  onSelect: (id: string) => void;
}) {
  const selfId = () => selfMachineId();
  const options = () =>
    props.machines.map((m) => ({
      id: m.id,
      label: m.id === selfId() ? t("addProvider.machineLocal", { name: deviceName(m) }) : deviceName(m),
    }));
  return (
    <View
      testID="provider-machine-bar"
      class="mb-2.5 flex-row items-center justify-between gap-2 rounded-[10px] border-[0.5px] border-hairline bg-background/70 px-2.5 py-1.5"
      style={{ borderCurve: "continuous" }}
    >
      <View class="shrink-0 flex-row items-center gap-1.5">
        <MachineMark machine={props.active} size={16} />
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {t("addProvider.targetMachine")}
        </Text>
      </View>
      <SegmentedControl
        testIDPrefix="provider-machine"
        value={props.active.id}
        options={options()}
        onChange={props.onSelect}
      />
    </View>
  );
}

function DetectedAccountsSection(props: {
  host: CairnMachine;
  multiMachine: boolean;
  items: readonly DetectedVendorItem[];
  unchecked: Record<string, true>;
  disabled?: boolean;
  onToggle: (key: string) => void;
  onToggleAll: () => void;
}) {
  const keyOf = (vendor: string) => `${props.host.id}:${vendor}`;
  const checkedCount = () => props.items.filter((item) => !props.unchecked[keyOf(item.vendor)]).length;
  const allChecked = () => props.items.length > 0 && checkedCount() === props.items.length;
  const heading = () =>
    props.multiMachine
      ? t("addProvider.detectedHeadingMachine", { name: deviceName(props.host) })
      : t("addProvider.detectedHeadingLocal");

  return (
    <View class="gap-1.5">
      <View class="flex-row items-center justify-between px-0.5">
        <Text class="text-[12px] font-medium text-muted-foreground">{heading()}</Text>
        <Button
          testID="provider-detected-toggle-all"
          disabled={props.disabled}
          onPress={props.onToggleAll}
          style={{ borderCurve: "continuous" }}
          class={`rounded-[6px] px-1.5 py-0.5 ${FILL.idle} active:bg-foreground/[0.14] ${props.disabled ? "opacity-60" : ""}`}
        >
          <Text class="text-[12px] font-medium text-muted-foreground">
            {allChecked() ? t("addProvider.deselectAll") : t("addProvider.selectAll")}
          </Text>
        </Button>
      </View>
      <View
        testID="provider-detected-list"
        class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background"
        style={{ borderCurve: "continuous" }}
      >
        <Each of={props.items} key={(item) => item.vendor}>
          {(item, index) => {
            const checked = () => !props.unchecked[keyOf(item().vendor)];
            const last = () => index() === props.items.length - 1;
            return (
              <Button
                testID={`provider-detected-${item().vendor}`}
                selected={checked()}
                disabled={props.disabled}
                onPress={() => props.onToggle(keyOf(item().vendor))}
                class={`flex-row items-center gap-2.5 px-3 py-2.5 ${last() ? "" : "border-b-[0.5px] border-hairline"} ${FILL.idle} active:bg-foreground/[0.14] ${props.disabled ? "opacity-60" : ""}`}
              >
                <View
                  style={{ width: 17, height: 17, borderRadius: 5, borderCurve: "continuous" }}
                  class={`shrink-0 items-center justify-center ${
                    checked() ? "bg-primary" : "border border-foreground/[0.28] bg-background"
                  }`}
                >
                  <If when={checked()}>
                    <Icon name="check" size={12} tone="primary-fg" />
                  </If>
                </View>
                <SourceMark provider={sourceOfVendor(item().vendor)} size={18} />
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {providerName(item().vendor)}
                  </Text>
                  <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {formatAccountIdentity(item().identity) ?? t("addProvider.detectedFallback")}
                  </Text>
                </View>
              </Button>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function ReadyVendorTile(props: { item: ReadyVendorItem; onPress: () => void }) {
  return (
    <Button
      testID={`provider-vendor-${props.item.vendor}`}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-9 flex-1 min-w-0 flex-row items-center gap-2 rounded-[9px] border-[0.5px] border-hairline bg-background px-2.5 ${FILL.idle} active:bg-foreground/[0.14]`}
    >
      <SourceMark provider={sourceOfVendor(props.item.vendor)} size={16} />
      <Text class="min-w-0 flex-1 text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {providerName(props.item.vendor)}
      </Text>
      <If when={props.item.webOnly}>
        <Text
          testID={`provider-vendor-web-badge-${props.item.vendor}`}
          class="shrink-0 text-[11px] text-muted-foreground"
        >
          {t("addProvider.webLogin")}
        </Text>
      </If>
    </Button>
  );
}

function UnavailableVendorsDisclosure(props: { vendors: readonly AccountVendor[] }) {
  const expanded = signal(false);
  return (
    <View
      testID="provider-unavailable-box"
      class="rounded-[10px] bg-foreground/[0.035] px-2.5 py-2"
      style={{ borderCurve: "continuous" }}
    >
      <Button
        testID="provider-unavailable-toggle"
        expanded={expanded()}
        onPress={() => expanded.update((v) => !v)}
        class="flex-row items-center justify-between gap-2"
      >
        <Text class="text-[12px] text-muted-foreground">{t("addProvider.unavailableToggle")}</Text>
        <FoldChevron open={expanded()} />
      </Button>
      <If when={expanded()}>
        <View class="flex-row flex-wrap gap-1.5 pt-2">
          <Each of={props.vendors} key={(v) => v}>
            {(vendor) => (
              <View
                style={{ borderCurve: "continuous" }}
                class="h-[26px] flex-row items-center gap-1.5 rounded-[7px] border-[0.5px] border-hairline bg-background/70 px-2 opacity-70"
              >
                <SourceMark provider={sourceOfVendor(vendor())} size={13} />
                <Text class="text-[12px] text-muted-foreground">{providerName(vendor())}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export interface SubscriptionFooterState {
  hint: string;
  primary: {
    testID: string;
    label: string;
    busy: boolean;
    disabled: boolean;
    onPress: () => void;
  } | null;
}

export function createSubscriptionState(props: {
  window: LoginSheetWindow;
  onDone: (providerId?: string) => void;
}) {
  const pickedMachineId = signal<string | null>(null);
  const unchecked = signal<Record<string, true>>({});

  const onlineMachines = () => onlineAccountHosts();
  const rawMachinesState = () =>
    resolveMachineCollectionState({
      connectionState: connectionState(),
      hasBootstrap: bootstrapData() !== null,
      localBridgeActive: localHostBridgeActive(),
      localRunnerState: hostTrayState()?.runner ?? null,
      count: onlineMachines().length,
    });
  const activeMachine = () => {
    const list = onlineMachines();
    const picked = pickedMachineId();
    if (picked) {
      const found = list.find((m) => m.id === picked);
      if (found) return found;
    }
    return defaultOnlineMachine(list);
  };
  const machinesState = () =>
    resolveSubscriptionAccountsState({
      machineState: rawMachinesState(),
      activeMachine: activeMachine(),
    });
  const partitioned = () => partitionSubscriptionVendors(activeMachine());
  const selectedDetected = () => {
    const host = activeMachine();
    if (!host) return [];
    const map = unchecked();
    return partitioned().detected.filter((item) => !map[`${host.id}:${item.vendor}`]);
  };

  const importAction = useFallibleAction({ resetOn: () => activeMachine()?.id ?? null });
  const importing = () => importAction.pending() || importingAccounts();

  const toggleDetected = (key: string) => {
    if (importing()) return;
    importAction.clearError();
    unchecked.update((prev) => {
      const next = { ...prev };
      if (next[key]) delete next[key];
      else next[key] = true;
      return next;
    });
  };

  const toggleAllDetected = () => {
    if (importing()) return;
    const host = activeMachine();
    if (!host) return;
    importAction.clearError();
    const list = partitioned().detected;
    const allChecked = list.every((item) => !unchecked()[`${host.id}:${item.vendor}`]);
    unchecked.update((prev) => {
      const next = { ...prev };
      for (const item of list) {
        const key = `${host.id}:${item.vendor}`;
        if (allChecked) next[key] = true;
        else delete next[key];
      }
      return next;
    });
  };

  const importSelected = () =>
    importAction.run(async () => {
      const host = activeMachine();
      const chosen = selectedDetected();
      if (!host || chosen.length === 0) return { ok: true };
      const hostName = deviceName(host);
      const { imported, interactive, failed, lastError } = await importDetectedAccounts(
        chosen.map((item) => ({ hostId: host.id, hostName, vendor: item.vendor })),
        props.window,
      );
      if (interactive) {
        props.onDone();
        return { ok: true };
      }
      if (imported.length > 0 && failed === 0) {
        props.onDone(sourceOfVendor(imported[0]!));
        return { ok: true };
      }
      if (imported.length > 0 && failed > 0) {
        return {
          ok: false,
          error: lastError || t("addProvider.toastImportedPartial", { ok: imported.length, failed }),
        };
      }
      if (failed > 0) {
        return {
          ok: false,
          error: lastError || t("addProvider.toastImportFailed", { message: "unknown" }),
        };
      }
      return { ok: true };
    });

  const startVendorLogin = (item: ReadyVendorItem) => {
    if (item.webOnly) {
      props.onDone();
      void beginAccountLogin({
        hostId: SERVER_HOST_ID,
        hostName: t("addProvider.webLogin"),
        vendor: item.vendor,
        window: props.window,
      });
      return;
    }
    const host = activeMachine();
    if (!host) return;
    props.onDone();
    void addAccount(host, item.vendor, props.window);
  };

  const footer = (): SubscriptionFooterState => {
    const machines = onlineMachines();
    if (machinesState() === "loading") {
      return { hint: "", primary: null };
    }
    const host = activeMachine();
    const detected = partitioned().detected;
    const selected = selectedDetected();
    if (detected.length > 0 && host) {
      const name = deviceName(host);
      return {
        hint:
          machines.length <= 1
            ? t("addProvider.footerImportDirect", { name })
            : t("addProvider.footerTargetMachine", { name }),
        primary: {
          testID: "provider-import-selected",
          label:
            selected.length > 0
              ? t("addProvider.importSelected", { count: selected.length })
              : t("addProvider.importEmpty"),
          busy: importing(),
          disabled: selected.length === 0 || importing(),
          onPress: () => void importSelected(),
        },
      };
    }
    if (host) {
      const name = deviceName(host);
      return {
        hint:
          machines.length <= 1
            ? t("addProvider.footerLoginDirect", { name })
            : t("addProvider.footerLoginTarget", { name }),
        primary: null,
      };
    }
    return {
      hint:
        partitioned().ready.length > 0
          ? t("addProvider.footerWebOnly")
          : "",
      primary: null,
    };
  };

  return {
    pickedMachineId,
    unchecked,
    onlineMachines,
    machinesState,
    activeMachine,
    partitioned,
    selectedDetected,
    toggleDetected,
    toggleAllDetected,
    startVendorLogin,
    importing,
    importError: importAction.error,
    clearImportError: importAction.clearError,
    retryImport: () => void importSelected(),
    footer,
  };
}

export function SubscriptionTabBody(props: {
  state: ReturnType<typeof createSubscriptionState>;
}) {
  const machines = () => props.state.onlineMachines();
  const machinesState = () => props.state.machinesState();
  const active = () => props.state.activeMachine();
  const multiMachine = () => machines().length >= 2;
  const part = () => props.state.partitioned();
  const readyRows = () => pairItems(part().ready);
  const subHint = () => {
    const host = active();
    if (!host) return "";
    return machines().length === 1
      ? t("addProvider.clickDirectLogin")
      : t("addProvider.loginToMachine", { name: deviceName(host) });
  };

  const emptyAction = () => {
    if (localHostBridgeActive() && hostTrayState()?.runner !== "on") {
      return {
        label: t("addProvider.startLocalRunner"),
        busy: togglingLocalRunner(),
        onPress: () => void toggleLocalRunner(true),
      };
    }
    if (canUseThisComputer() && !hostConfig()) {
      return {
        label: t("addProvider.startLocalService"),
        busy: false,
        onPress: () => void useThisComputer(),
      };
    }
    return {
      label: t("addProvider.openDevices"),
      busy: false,
      onPress: () => openSettings("machines"),
    };
  };

  return (
    <View class="flex-1 min-h-0">
      <If when={machinesState() !== "loading" && multiMachine() ? active() : null}>
        {(host) => (
          <MachineSelectorBar
            machines={machines()}
            active={host()}
            onSelect={(id) => { if (!props.state.importing()) props.state.pickedMachineId.set(id); }}
          />
        )}
      </If>
      <If
        when={machinesState() === "loading"}
        else={
          <AppScroll class="flex-1 min-h-0" fadeEdges={14} contentClass="gap-3 pr-1">
            <If when={machinesState() === "empty"}>
              <View
                testID="provider-machines-empty"
                class="flex-row items-center justify-between gap-3 rounded-[10px] border-[0.5px] border-hairline bg-background px-3 py-2.5"
                style={{ borderCurve: "continuous" }}
              >
                <Text class="min-w-0 flex-1 text-[12px] leading-[17px] text-muted-foreground">
                  {part().ready.length > 0 ? t("addProvider.noOnlineWithWeb") : t("addProvider.noOnlineMachines")}
                </Text>
                <MacButton
                  testID="provider-machines-empty-action"
                  label={emptyAction().label}
                  busy={emptyAction().busy}
                  onPress={emptyAction().onPress}
                />
              </View>
            </If>
            <If when={part().detected.length > 0 ? active() : null}>
              {(host) => (
                <DetectedAccountsSection
                  host={host()}
                  multiMachine={multiMachine()}
                  items={part().detected}
                  unchecked={props.state.unchecked()}
                  disabled={props.state.importing()}
                  onToggle={props.state.toggleDetected}
                  onToggleAll={props.state.toggleAllDetected}
                />
              )}
            </If>
            <If when={part().ready.length > 0}>
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between px-0.5">
                  <Text class="text-[12px] font-medium text-muted-foreground">
                    {part().detected.length > 0 ? t("addProvider.otherVendors") : t("addProvider.chooseVendor")}
                  </Text>
                  <If when={subHint()}>
                    {(text) => <Text class="text-[11px] text-muted-foreground">{text()}</Text>}
                  </If>
                </View>
                <View class="gap-1.5">
                  <Each of={readyRows()} key={(row) => row[0].vendor}>
                    {(row) => (
                      <View class="flex-row gap-1.5">
                        <ReadyVendorTile item={row()[0]} onPress={() => props.state.startVendorLogin(row()[0])} />
                        <If when={row()[1]} else={<View class="flex-1" />}>
                          {(second) => (
                            <ReadyVendorTile item={second()} onPress={() => props.state.startVendorLogin(second())} />
                          )}
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            </If>
            <If when={part().unavailable.length > 0}>
              <UnavailableVendorsDisclosure vendors={part().unavailable} />
            </If>
          </AppScroll>
        }
      >
        <View class="flex-1 items-center justify-center gap-2 py-12">
          <LoadingLine testID="provider-machines-loading" label={t("addProvider.loadingMachines")} />
          <Text testID="provider-machines-loading-hint" class="text-[12px] text-muted-foreground">
            {t("addProvider.loadingMachinesHint")}
          </Text>
        </View>
      </If>
      <If when={Boolean(props.state.importError())}>
        <View class="pt-2">
          <InlineActionFeedback
            compact
            testID="provider-import"
            pending={false}
            error={props.state.importError()}
            onRetry={props.state.retryImport}
            onDismiss={props.state.clearImportError}
          />
        </View>
      </If>
    </View>
  );
}
