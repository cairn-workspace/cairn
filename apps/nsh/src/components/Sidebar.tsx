import { MenuButton } from "../ui/menu-button";
import { DiskCard } from "./DiskCard";
import { SidebarProjectsSection } from "./SidebarProjectsSection";
import { createMotion, Easing, effect, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type {
  CairnMachine,
  MachineAccountEntry,
  MachineVendorAccounts,
} from "../api/types";
import { openCairnDocs } from "../lib/docs-links";
import { t } from "../i18n";
import { deviceName, machineActivity, providerName } from "../lib/format";
import { quotaLines } from "../lib/accounts";
import { partitionMachineVendors } from "../lib/machine-popover";
import {
  activeTaskTodo,
  appZoom,
  activeView,
  bootstrapData,
  connectionState,
  coordinatorTodos,
  currentMachine,
  foldedCoordinator,
  isTodoManualUnread,
  openChangelogWindow,
  openNativeMenu,
  openOnboarding,
  isDevelopmentBuild,
  openSettings,
  searchOpen,
  traceLocale,
  appUpdatePhase,
  appUpdateProgress,
  appUpdateSidebarFailed,
  appUpdateSnapshot,
  checkAppUpdate,
  relaunchIntoUpdate,
  selectedMachineId,
  selectView,
  refreshBootstrapQuiet,
  switchMachineAccount,
  sidebarOpen,
  sidebarLaidWidth,
  todoSection,
  toggleCoordinatorFold,
  toggleSidebar,
} from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { EntityHover } from "../ui/entity-hover";
import { dimmedBehind } from "../ui/app-focus";
import {
  CairnMark,
  EngineMark,
  Icon,
  machineIconName,
  MachineMark,
  UpdateProgressRing,
} from "../ui/icons";
import { Spinner } from "../ui/loading";
import { type AppUpdatePhase, appUpdateTooltip } from "../lib/app-update";
import {
  BranchLineRow,
  PanelToggleButton,
  TOOLBAR_BUTTON,
  NativePopover,
  NativePressButton,
  TOOLBAR_ICON_SIZE,
  GlassIconButton,
  GlassPillGroup,
  MacButton,
  StatusDot,
} from "../ui/primitives";
import { withLatinSpaces } from "../lib/task-standing";
import { copyThreadLink, openTask, openTaskMenu } from "../ui/task-menu";
import { sidebarSlide } from "../ui/panel-slide";
import { FILL, SIDEBAR_GROUND } from "../ui/surface-tokens";
import { AccountFace } from "../ui/account-face";
import { MenuActionRow, TopBar, TopBarScroll } from "../ui/top-bar";
import { AccountQuotaMetaRow, addAccount, hasRemainingCachedQuota, QuotaRow } from "./AccountParts";
import { EmptyLine } from "../ui/feedback";
import { NativeTooltip } from "../ui/native-tooltip";
import { AppScroll } from "../ui/app-scroll";

function activeAccountOf(slot?: MachineVendorAccounts): MachineAccountEntry | null {
  if (!slot || !slot.accounts || slot.accounts.length === 0) return null;
  if (slot.activeAccountId) {
    const found = slot.accounts.find((a) => a.id === slot.activeAccountId);
    if (found) return found;
  }
  return slot.accounts[0] ?? null;
}

function machineNeedsAttention(m: CairnMachine): boolean {
  const accounts = m.capabilities?.accounts;
  if (!accounts) return false;
  for (const slot of Object.values(accounts)) {
    const active = activeAccountOf(slot);
    if (!active) continue;
    if (active.state === "limited" || active.state === "needs-sign-in" || active.state === "expired") {
      return true;
    }
  }
  return false;
}

function machineQuietSummary(m: CairnMachine): { text: string; attention: boolean } {
  if (!m.online) return { text: machineActivity(m), attention: m.offlineReason === "connection_lost" };
  const accounts = m.capabilities?.accounts;
  if (accounts) {
    const names: string[] = [];
    let attentionVendor = "";
    let attentionKind = "";
    for (const [vendor, slot] of Object.entries(accounts)) {
      const active = activeAccountOf(slot);
      if (!active) continue;
      const vLabel = providerName(vendor);
      names.push(vLabel);
      if (!attentionVendor && active.state === "limited") {
        attentionVendor = vLabel;
        attentionKind = t("sidebar.quotaExhausted");
      } else if (!attentionVendor && (active.state === "needs-sign-in" || active.state === "expired")) {
        attentionVendor = vLabel;
        attentionKind = t("sidebar.needsRelogin");
      }
    }
    if (attentionVendor) {
      return { text: `${attentionVendor} ${attentionKind}`, attention: true };
    }
    if (names.length > 0) {
      return { text: names.slice(0, 3).join(" · "), attention: false };
    }
  }
  return { text: machineActivity(m), attention: false };
}

const BESIDE_WINDOW_BUTTONS = 90;
const SIDEBAR_TOGGLE_LEFT = platform.os === "macos" ? BESIDE_WINDOW_BUTTONS : 10;
const SIDEBAR_ACTIONS_INSET = 10;
export const COLLAPSED_ACTIONS_RIGHT = SIDEBAR_TOGGLE_LEFT + 36 + 6 + 36;

export function TopActionsCapsule(props: { windowButtons?: boolean }) {
  const open = signal(false);
  const drillMachineId = signal<string | null>(null);
  const unmanagedOpen = signal(false);
  const machines = () => bootstrapData()?.machines ?? [];
  const active = () => currentMachine();
  const anyAttention = () => machines().some((m) => machineNeedsAttention(m));
  const drilledMachine = () => machines().find((m) => m.id === drillMachineId()) ?? null;
  const signIn = (host: CairnMachine, vendor: string) => {
    open.set(false);
    void addAccount(host, vendor, "main");
  };
  const signInOptions = (host: CairnMachine) =>
    Object.entries(host.capabilities?.accounts ?? {}).flatMap(([vendor, slot]) =>
      slot && (slot.detected || slot.canSignIn !== false) ? [{ vendor, slot }] : [],
    );
  const openDrill = (id: string) => {
    unmanagedOpen.set(false);
    drillMachineId.set(id);
  };

  return (
    <>
      <View style={{ position: "absolute", top: 8, left: props.windowButtons ? BESIDE_WINDOW_BUTTONS : SIDEBAR_TOGGLE_LEFT }}>
        <GlassPillGroup>
          <PanelToggleButton
            side="left"
            shown={sidebarSlide.shown}
            testID={sidebarOpen() ? "sidebar-collapse-btn" : "sidebar-expand-btn"}
            accessibilityLabel={sidebarOpen() ? t("sidebar.collapse") : t("sidebar.expand")}
            onPress={toggleSidebar}
          />
        </GlassPillGroup>
      </View>
      <View
        testID="sidebar-actions"
        style={{
          position: "absolute",
          top: 8,
          left: sidebarOpen() ? sidebarLaidWidth() - SIDEBAR_ACTIONS_INSET - 64 : COLLAPSED_ACTIONS_RIGHT - 36,
          ...sidebarSlide.rider(sidebarLaidWidth() - SIDEBAR_ACTIONS_INSET - COLLAPSED_ACTIONS_RIGHT),
        }}
      >
      <GlassPillGroup class="shrink-0">
      <NativePopover
        testID="place-popover-window"
        zoom={appZoom()}
        open={open()}
        onOpenChange={(next) => {
          open.set(next);
          if (next) void refreshBootstrapQuiet();
          if (!next) {
            drillMachineId.set(null);
            unmanagedOpen.set(false);
          }
        }}
        width={344}
        estimatedHeight={280}
        placement="bottom"
        align="start"
        offset={8}
        trigger={({ measure, toggle, warmAnchor }) => (
          <NativePressButton
            testID="place-menu-trigger"
            active={open()}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel={t("sidebar.viewRunners")}
            class={`${TOOLBAR_BUTTON} rounded-full items-center justify-center shrink-0`}
          >
            {measure}
            <View class={`relative items-center justify-center ${dimmedBehind()}`}>
              <Icon
                name={machineIconName(active())}
                size={TOOLBAR_ICON_SIZE}
               
                tone={active()?.online ? "fg" : "muted"}
              />
              <If when={anyAttention()}>
                <View
                  class="h-1.5 w-1.5 rounded-full bg-status-waiting"
                  style={{ position: "absolute", top: -1, right: -2 }}
                />
              </If>
            </View>
          </NativePressButton>
        )}
      >
        <View class="p-2">
        <If when={drilledMachine() === null}>
          <View testID="place-popover-list" class="gap-1">
            <View class="flex-row items-center justify-between px-2.5 pt-1 pb-1.5">
              <Text class="text-[13px] font-semibold text-foreground">{t("sidebar.runnersHeading")}</Text>
              <Text class="text-[12px] text-muted-foreground">
                <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{machines().filter((m) => m.online).length}/{machines().length}</Text>{t("sidebar.onlineSuffix")}
              </Text>
            </View>
            <Each of={machines()} key={(m) => m.id}>
              {(m) => {
                const isSelected = () => active()?.id === m().id;
                const summary = () => machineQuietSummary(m());
                const runningCount = () => m().running?.length ?? 0;
                const line2 = () => {
                  const base = summary().text;
                  if (m().online && runningCount() > 0 && !summary().attention && !base.includes(t("sidebar.runningToken"))) {
                    return t("sidebar.runningPrefix", { count: runningCount(), base });
                  }
                  return base;
                };
                return (
                  <Button
                    testID={`place-option-${m().id}`}
                    accessibilityLabel={t("sidebar.viewRunnerAccounts", { name: deviceName(m()) })}
                    onPress={() => openDrill(m().id)}
                    style={{ borderCurve: "continuous" }}
                    class={`flex-row items-center gap-2.5 rounded-[11px] px-2.5 py-2 ${
                      isSelected()
                        ? "bg-background/75 border-[0.5px] border-foreground/[0.08]"
                        : "hover:bg-foreground/[0.055] border-[0.5px] border-transparent"
                    }`}
                  >
                    <View class="relative h-8 w-8 items-center justify-center shrink-0">
                      <MachineMark machine={m()} size={30} />
                      <View
                        class={`h-[7px] w-[7px] rounded-full border border-background ${m().online ? "bg-status-running" : "bg-muted-foreground/45"}`}
                        style={{ position: "absolute", right: -1, bottom: -1 }}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text
                          class={`text-[13px] shrink ${isSelected() ? "font-medium text-foreground" : "font-normal text-foreground"}`}
                          style={{ numberOfLines: 1 }}
                        >
                          {deviceName(m())}
                        </Text>
                        <If when={isSelected()}>
                          <View
                            class="rounded-[5px] bg-foreground/[0.07] px-1.5 py-[1px] shrink-0"
                            style={{ borderCurve: "continuous" }}
                          >
                            <Text class="text-[11px] font-medium text-muted-foreground">{t("sidebar.defaultBadge")}</Text>
                          </View>
                        </If>
                      </View>
                      <View class="flex-row items-center gap-1.5">
                        <If when={summary().attention}>
                          <View class="h-[5.5px] w-[5.5px] rounded-full bg-status-waiting shrink-0" />
                        </If>
                        <Text class="text-[12px] text-muted-foreground flex-1" style={{ numberOfLines: 1 }}>
                          {line2()}
                        </Text>
                      </View>
                    </View>
                    <Icon name="chevron-right" size={16} tone="muted" />
                  </Button>
                );
              }}
            </Each>
            <If when={machines().length > 0}>
              <View class="h-[0.5px] bg-foreground/[0.08] my-1 mx-1" />
            </If>
            <MenuActionRow
              testID="place-connect-more-btn"
              icon="settings"
              label={t("sidebar.manageRunners")}
              onPress={() => {
                open.set(false);
                openSettings("machines");
              }}
            />
          </View>
        </If>

        <If when={drilledMachine()}>
          {(m) => {
            const parts = () => partitionMachineVendors(m());
            const isDefault = () => active()?.id === m().id;
            const osLine = () => {
              const os = m().capabilities?.osPlatform;
              const arch = m().capabilities?.arch;
              if (os === "darwin") return arch ? `macOS ${arch}` : "macOS";
              if (os === "linux") return arch ? `Linux ${arch}` : "Linux";
              return os ?? "";
            };
            const runningCount = () => m().running?.length ?? 0;
            return (
              <View testID="place-popover-accounts" class="gap-2">
                <View class="gap-1 pb-1.5 border-b-[0.5px] border-foreground/[0.08]">
                  <View class="flex-row items-center justify-between gap-2">
                    <Button
                      onPressDown={() => {
                        drillMachineId.set(null);
                        unmanagedOpen.set(false);
                      }}
                      style={{ borderCurve: "continuous" }}
                      class="flex-1 min-w-0 flex-row items-center gap-1 rounded-[8px] px-1.5 h-7 hover:bg-foreground/[0.055]"
                    >
                      <Icon name="chevron-left" size={16} tone="muted" />
                      <StatusDot tone={m().online ? "running" : "neutral"} size={6} />
                      <Text
                        class="text-[13px] font-medium text-foreground flex-1"
                        style={{ numberOfLines: 1 }}
                      >
                        {deviceName(m())}
                      </Text>
                    </Button>
                    <If when={isDefault()}>
                      <Text class="text-[12px] text-muted-foreground pr-1 shrink-0">{t("sidebar.defaultRunner")}</Text>
                    </If>
                    <If when={!isDefault()}>
                      <MacButton
                       
                        testID={`place-set-default-${m().id}`}
                        label={t("sidebar.setDefault")}
                        onPress={() => {
                          selectedMachineId.set(m().id);
                        }}
                      />
                    </If>
                  </View>
                  <Text class="px-2 text-[12px] text-muted-foreground">
                    <If when={osLine()}>
                      <Text class="font-mono text-[11px]">{osLine()}</Text>
                      {" · "}
                    </If>
                    {!m().online ? t("sidebar.offlineShort") : runningCount() > 0 ? <>{t("sidebar.runningToken")} <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{runningCount()}</Text></> : t("sidebar.idle")}
                  </Text>
                </View>

                <AppScroll fadeEdges class="max-h-[380px]" contentClass="gap-2 py-0.5">
                  <If when={parts().managed.length === 0}>
                    <EmptyLine testID="sidebar-empty-machine-accounts" text={t("sidebar.emptyAccounts")} align="center" class="py-4" />
                  </If>
                  <Each of={parts().managed} key={(entry) => entry[0]}>
                    {(entry) => {
                      const vendor = () => entry()[0];
                      const slot = () => entry()[1];
                      return (
                        <View
                          style={{ borderCurve: "continuous" }}
                          class="gap-1.5 rounded-[11px] bg-background/75 border-[0.5px] border-foreground/[0.08] p-2.5"
                        >
                          <View class="flex-row items-center gap-1.5 px-0.5">
                            <EngineMark runtime={vendor()} size={14} />
                            <Text class="text-[12px] font-semibold text-foreground flex-1">
                              {providerName(vendor())}
                            </Text>
                            <If when={m().online && (slot().detected || slot().canSignIn !== false)}>
                              <Button
                                testID={`account-add-${vendor()}`}
                                accessibilityLabel={t("sidebar.addAnotherAccount", { provider: providerName(vendor()) })}
                                onPress={() => signIn(m(), vendor())}
                                class="h-5 w-5 items-center justify-center rounded-md hover:bg-foreground/[0.055]"
                              >
                                <Icon name="plus" size={12} tone="muted" />
                              </Button>
                            </If>
                          </View>
                          <Each of={slot()?.accounts ?? []} key={(a) => a.id}>
                            {(acc) => {
                              const isCurrent = () => slot()?.activeAccountId === acc().id;
                              return (
                                <View class="gap-1">
                                  <Button
                                    disabled={!m().online}
                                    onPress={() => {
                                      void switchMachineAccount(
                                        m().id,
                                        vendor(),
                                        acc().id,
                                        acc().identity ?? acc().label,
                                      );
                                    }}
                                    style={{ borderCurve: "continuous" }}
                                    class={`flex-row items-center gap-2 rounded-[8px] px-2 py-1.5 ${
                                      isCurrent() ? FILL.selected : "hover:bg-foreground/[0.055]"
                                    }`}
                                  >
                                    <View class="flex-1 min-w-0">
                                      <Text
                                        class="text-[13px] font-medium text-foreground"
                                        style={{ numberOfLines: 1 }}
                                      >
                                        {acc().identity ?? acc().label ?? acc().id}
                                      </Text>
                                      <Text
                                        class="text-[12px] text-muted-foreground"
                                        style={{ numberOfLines: 1 }}
                                      >
                                        {acc().plan ||
                                          (acc().state === "signed-in"
                                            ? t("sidebar.signedIn")
                                            : acc().state === "limited" && !hasRemainingCachedQuota(quotaLines(acc()))
                                              ? t("sidebar.exhausted")
                                              : acc().state === "limited"
                                                ? t("sidebar.signedIn")
                                              : acc().state === "expired"
                                                ? t("sidebar.loginExpired")
                                                : t("sidebar.accountFallback"))}
                                      </Text>
                                    </View>
                                    <If when={isCurrent()}>
                                      <Icon name="check" size={16} tone="fg" />
                                    </If>
                                  </Button>
                                  <View class="px-2">
                                    <Each of={quotaLines(acc())} key={(q) => q.id}>
                                      {(q) => <QuotaRow line={q()} />}
                                    </Each>
                                    <AccountQuotaMetaRow
                                      host={m()}
                                      vendor={vendor()}
                                      account={acc()}
                                      quotas={quotaLines(acc())}
                                      supportsQuota={true}
                                      compact
                                    />
                                  </View>
                                </View>
                              );
                            }}
                          </Each>
                        </View>
                      );
                    }}
                  </Each>

                  <If when={parts().unmanaged.length > 0}>
                    <View class="gap-1 pt-0.5">
                      <Button
                        testID="place-unmanaged-toggle"
                        onPressDown={() => unmanagedOpen.update((v) => !v)}
                        style={{ borderCurve: "continuous" }}
                        class="h-7 flex-row items-center gap-1.5 rounded-[8px] px-1.5 hover:bg-foreground/[0.055]"
                      >
                        <FoldChevron open={unmanagedOpen()} />
                        <Text class="text-[12px] text-muted-foreground">
                          {t("sidebar.unmanagedAccountsLabel")} · <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{parts().unmanaged.length}</Text>
                        </Text>
                      </Button>
                      <If when={unmanagedOpen()}>
                        <View
                          testID="place-unmanaged-list"
                          style={{ borderCurve: "continuous" }}
                          class="rounded-[10px] border-[0.5px] border-foreground/[0.07] bg-foreground/[0.025] px-2.5 py-1 gap-0.5"
                        >
                          <Each of={parts().unmanaged} key={(entry) => entry[0]}>
                            {(entry) => (
                              <View class="h-8 flex-row items-center gap-2 border-b-[0.5px] border-hairline/70 last:border-b-0">
                                <EngineMark runtime={entry()[0]} size={13} />
                                <Text class="text-[12px] font-medium text-muted-foreground shrink-0">
                                  {providerName(entry()[0])}
                                </Text>
                                <Text
                                  class="flex-1 text-right font-mono text-[11px] text-muted-foreground"
                                  style={{ numberOfLines: 1 }}
                                >
                                  {entry()[1]?.detected?.identity ?? ""}
                                </Text>
                                <MacButton
                                  testID={`account-import-${entry()[0]}`}
                                 
                                  label={t("sidebar.import")}
                                  onPress={() => signIn(m(), entry()[0])}
                                />
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </If>
                </AppScroll>

                <If when={m().online && signInOptions(m()).length > 0}>
                  <MenuActionRow
                    testID="account-add"
                    icon="plus"
                    label={t("sidebar.addAccount")}
                    menu={() => signInOptions(m()).map(({ vendor, slot }) => ({
                      label: slot.detected?.identity
                        ? t("sidebar.importLabel", { provider: providerName(vendor), identity: slot.detected.identity })
                        : providerName(vendor),
                      onSelect: () => signIn(m(), vendor),
                    }))}
                  />
                </If>
                <MenuActionRow
                  testID="place-manage-accounts"
                  icon="settings"
                  label={t("sidebar.manageAccounts")}
                  class="border-t-[0.5px] border-foreground/[0.08]"
                  onPress={() => {
                    open.set(false);
                    openSettings("models");
                  }}
                />
              </View>
            );
          }}
        </If>
        </View>
      </NativePopover>

        <If when={sidebarOpen()}>
          <GlassIconButton
            testID="sidebar-search-btn"
            icon="search"
            accessibilityLabel={t("sidebar.searchLabel")}
            onPress={() => searchOpen.set("tasks")}
          />
        </If>
      </GlassPillGroup>
      </View>
    </>
  );
}

function AccountMenu() {
  const userName = () => {
    const u = bootstrapData()?.user;
    return u?.displayName ?? u?.name ?? u?.email ?? "Cairn";
  };

  return (
    <MenuButton
      testID="open-settings-btn"
      above
      accessibilityLabel={t("sidebar.accountMenuLabel")}
      items={() => [
        { label: t("sidebar.settings"), symbol: "gearshape", shortcut: "mod+,", onSelect: () => openSettings() },
        { label: t("sidebar.docs"), symbol: "book", onSelect: () => void openCairnDocs(traceLocale()) },
        ...(isDevelopmentBuild() ? [{ label: t("sidebar.onboarding"), symbol: "sparkles", onSelect: () => openOnboarding() }] : []),
        { label: t("sidebar.changelog"), symbol: "doc.text", onSelect: () => openChangelogWindow() },
      ]}
      class="shrink min-w-0 h-8 flex-row items-center gap-2 rounded-full pl-1 pr-3 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
    >
      <AccountFace name={userName()} picture={bootstrapData()?.user?.avatarUrl} size={24} />
      <Text class="shrink min-w-0 text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
        {userName()}
      </Text>
    </MenuButton>
  );
}

function UpdateButton() {
  const state = () => appUpdateSnapshot();
  const phase = () => appUpdatePhase();
  const visible = () => {
    const p = phase();
    return p === "downloading" || p === "ready" || p === "installing" || appUpdateSidebarFailed();
  };
  const motion = createMotion({ initial: { opacity: 1, scale: 1 } });
  let prevVisible = false;
  let prevPhase: AppUpdatePhase = "idle";

  effect(() => {
    const shown = visible();
    const p = phase();
    untracked(() => {
      if (shown && !prevVisible) {
        if (reduceMotion()) {
          motion.reset();
        } else {
          void motion.play({
            duration: 220,
            easing: Easing.bezier(0.16, 1, 0.3, 1),
            keyframes: { opacity: [0, 1], scale: [0.82, 1] },
          });
        }
      } else if (shown && p === "ready" && prevPhase !== "ready") {
        if (!reduceMotion()) {
          void motion.play({
            duration: 260,
            easing: Easing.out(Easing.cubic),
            keyframes: { scale: [0.86, 1.08, 1] },
          });
        }
      }
      prevVisible = shown;
      prevPhase = p;
    });
  });

  const tooltipText = () => appUpdateTooltip(state());

  return (
    <If when={visible()}>
      <View style={motion.style}>
        <NativeTooltip text={tooltipText()} placement="top" testID="tooltip-update">
          <If when={phase() === "downloading"}>
            <NativePressButton
              testID="sidebar-update-downloading"
              accessibilityLabel={tooltipText()}
              onPress={() => openSettings("general")}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <If when={appUpdateProgress() !== null}>
                <UpdateProgressRing progress={appUpdateProgress()!} size={16} />
              </If>
              <If when={appUpdateProgress() === null}>
                <Spinner size={14} />
              </If>
            </NativePressButton>
          </If>
          <If when={phase() === "ready"}>
            <NativePressButton
              testID="sidebar-update-btn"
              accessibilityLabel={tooltipText()}
              onPress={() => void relaunchIntoUpdate()}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <View class="h-[16px] w-[16px] items-center justify-center rounded-full bg-update-accent">
                <View style={{ transform: [{ rotate: "180deg" }] }}>
                  <Icon name="arrow-up" size={12} tone="viewer" />
                </View>
              </View>
            </NativePressButton>
          </If>
          <If when={phase() === "installing"}>
            <NativePressButton
              testID="sidebar-update-installing"
              disabled
              accessibilityLabel={tooltipText()}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <Spinner size={14} />
            </NativePressButton>
          </If>
          <If when={appUpdateSidebarFailed()}>
            <NativePressButton
              testID="sidebar-update-retry-btn"
              accessibilityLabel={tooltipText()}
              onPress={() => void checkAppUpdate(true)}
              class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
            >
              <View class="h-[16px] w-[16px] items-center justify-center rounded-full bg-status-error-soft border-[0.5px] border-status-error/35">
                <Icon name="refresh-cw" size={12} tone="error" />
              </View>
            </NativePressButton>
          </If>
        </NativeTooltip>
      </View>
    </If>
  );
}

function UsageButton() {
  return (
    <NativeTooltip text={t("sidebar.usage")} placement="top" testID="tooltip-usage">
      <NativePressButton
        testID="sidebar-usage-btn"
        accessibilityLabel={t("sidebar.usage")}
        onPress={() => openSettings("usage")}
        class="h-8 w-8 shrink-0 rounded-full items-center justify-center"
      >
        <Icon name="bar-chart" size={16} tone="muted" />
      </NativePressButton>
    </NativeTooltip>
  );
}

export function Sidebar() {
  const hovered = signal(false);
  const isCoord = () => activeView().kind === "coordinator";
  const folded = () => foldedCoordinator();
  const hasWaiting = () => coordinatorTodos().some((item) => todoSection(item) === "needs_input");
  const openCoordinatorContextMenu = (at: { x: number; y: number }) => {
    openNativeMenu(
      [
        {
          label: t("sidebar.openCoordinator"),
          symbol: "bubble.left",
          onSelect: () => selectView({ kind: "coordinator" }),
        },
        {
          label: folded() ? t("sidebarProjects.expandTasks") : t("sidebarProjects.collapseTasks"),
          symbol: folded() ? "chevron.down" : "chevron.right",
          onSelect: () => toggleCoordinatorFold(),
        },
        { type: "separator" },
        {
          label: t("sidebarProjects.copyLink"),
          symbol: "link",
          onSelect: () => copyThreadLink({ kind: "coordinator" }),
        },
        {
          label: t("sidebarProjects.refresh"),
          symbol: "arrow.clockwise",
          onSelect: () => {
            void refreshBootstrapQuiet();
          },
        },
      ],
      at,
    );
  };

  return (
    <View
      testID="sidebar"
      macos={{
        backdrop: { material: "sidebar", blending: "behindWindow", state: "followsWindowActiveState" },
      }}
      class={`flex-1 border-r-[0.5px] border-sidebar-border ${SIDEBAR_GROUND}`}
    >
      <TopBar />

      <TopBarScroll surface="translucent" contentClass={`px-2 pt-1.5 pb-3 gap-2 ${dimmedBehind()}`}>
        <View class="gap-0.5">
          <View
            testID="coordinator-row"
            onMouseEnter={() => hovered.set(true)}
            onMouseLeave={() => hovered.set(false)}
            onContextMenu={(e) => openCoordinatorContextMenu(e.pagePosition)}
            class={`h-8 flex-row items-center rounded-[10px] px-1.5 gap-1 ${
              isCoord() ? FILL.selected : "hover:bg-foreground/[0.055]"
            }`}
          >
            <Button
              testID="coordinator-fold"
              accessibilityLabel={folded() ? t("sidebarProjects.expandNamed", { name: "Coordinator" }) : t("sidebarProjects.collapseNamed", { name: "Coordinator" })}
              onPress={() => toggleCoordinatorFold()}
              class="h-6 w-6 items-center justify-center"
            >
              <If when={hovered()}>
                <FoldChevron open={!folded()} />
              </If>
              <If when={!hovered()}>
                <CairnMark size={16} tone="fg" />
              </If>
            </Button>
            <EntityHover entity={{ kind: "coordinator", id: "coordinator", label: "Coordinator" }} placement="right" class="flex-1">
              <Button
                testID="nav-coordinator"
                onPressDown={() => selectView({ kind: "coordinator" })}
                onPress={() => selectView({ kind: "coordinator" })}
                onContextMenu={(e) => openCoordinatorContextMenu(e.pagePosition)}
                class="flex-1 h-7 justify-center"
              >
                <Text
                  class={`text-[13px] ${
                    isCoord() ? "text-sidebar-accent-foreground" : "text-sidebar-foreground/85"
                  }`}
                  style={{ numberOfLines: 1 }}
                >
                  Coordinator
                </Text>
              </Button>
            </EntityHover>
            <If when={connectionState() === "error"}>
              <StatusDot tone="error" size={6} />
            </If>
            <If when={connectionState() !== "error" && hasWaiting()}>
              <View testID="coordinator-waiting-dot">
                <StatusDot tone="waiting" size={6} />
              </View>
            </If>
            <If when={coordinatorTodos().length > 0}>
              <Text
                testID="coordinator-task-count"
                class="pr-1.5 font-mono text-[12px] text-muted-foreground"
                style={{ fontVariant: ["tabular-nums"] }}
              >
                {coordinatorTodos().length}
              </Text>
            </If>
          </View>
          <If when={!folded() && coordinatorTodos().length > 0}>
            <View class="pl-2 gap-0">
              <Each of={coordinatorTodos()} key={(w) => w.id}>
                {(w, idx) => (
                  <EntityHover entity={{ kind: "todo", id: w().id, label: w().title }} placement="right">
                    <BranchLineRow
                      todo={w()}
                      testID={`worker-row-${w().id}`}
                      isLast={idx() === coordinatorTodos().length - 1}
                      title={withLatinSpaces(w().title)}
                      active={activeTaskTodo()?.id === w().id}
                      unread={isTodoManualUnread(w().id)}
                      unreadTestID={`worker-unread-dot-${w().id}`}
                      onPress={() => openTask(w())}
                      onContextMenu={(e) => openTaskMenu(w(), e)}
                    />
                  </EntityHover>
                )}
              </Each>
            </View>
          </If>
        </View>

        <SidebarProjectsSection />
      </TopBarScroll>

      <DiskCard />
      <View class={`px-2.5 py-2.5 flex-row items-center gap-1 ${dimmedBehind()}`}>
        <View class="flex-1 min-w-0 flex-row">
          <AccountMenu />
        </View>
        <UpdateButton />
        <UsageButton />
      </View>
    </View>
  );
}
