import { AdvancedSection } from "./AdvancedSection";
import { currentPlatformOs } from "../../lib/platform/index";
import {
  cleanup,
  keymap,
  linkedSignal,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  windowSize,
} from "nsh";
import { Button } from "nsh/base";
import { Window } from "nsh/desktop";
import { t, type I18nKey } from "../../i18n";
import type { SettingsSectionId } from "../../api/types";
import { FILL, SIDEBAR_GROUND, WINDOW_BACKDROP } from "../../ui/surface-tokens";
import {
  activeProjects,
  appZoom,
  appsCategory,
  bootstrapData,
  hostConfig,
  refreshAllAccountLogins,
  resetZoom,
  settingsMachineId,
  settingsProjectId,
  settingsQuery,
  settingsOpen,
  settingsSection,
  settingsSkillId,
  setSettingsSection,
  shortcutsOpen,
  stepZoom,
  createPairingCode,
  secretFormOpen,
} from "../../store/app-store";
import { deviceName } from "../../lib/format";
import { resolveSettingsSubpage } from "../../lib/settings-subpage";
import { SHORTCUTS } from "../../lib/shortcuts";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { SearchField } from "../../ui/search-field";
import { TooltipZoom } from "../../ui/native-tooltip";
import { effectiveZoomedSize, seedSettingsWidth, SETTINGS_WINDOW_DEFAULT_SIZE, SETTINGS_WINDOW_MIN_SIZE, settingsLayoutMetrics, settingsTopBarRightInset, zoomSurfaceStyle } from "../../lib/window-layout";
import { GlassCircleButton, NavHistoryPill, SettingsIconBadge } from "../../ui/primitives";
import {
  ADVANCED_NAV_ITEM,
  ADVANCED_NAV_ITEMS,
  ALL_SETTINGS_NAV_ITEMS,
  PRIMARY_NAV_ITEMS,
  filterSettingsNavItems,
  isAdvancedSettingsSection,
  type SettingsNavItem,
} from "../../lib/settings-nav";
import { loadDataForSection } from "../../store/settings-section-data";
import { HeaderSearch } from "../../ui/settings-parts";
import { desktopWindowTitleBar, TopBar, TopBarScroll } from "../../ui/top-bar";
import { AccountLoginSheet } from "./AccountLoginSheet";
import { CreateProjectSheet } from "../projects/CreateProjectSheet";
import { MachinesPageActions, MachinesSection } from "./MachinesSection";
import { ProjectsSection } from "../projects/ProjectsSection";
import { ModelsSection } from "./ModelsSection";
import { ShortcutsSheet } from "../shell/ShortcutsSheet";
import { AppsPageActions, AppsSection, GithubCodeSheet } from "./AppsSection";
import { GitPageActions, GitSection } from "../projects/GitSection";
import { AutomationsSection, newAutomationMenu } from "./AutomationsSection";
import { importSkillOpen, SkillsSection } from "./SkillsSection";
import { ConnectSheets } from "./ConnectSheets";
import { worktreesOpen } from "../../store/git-settings";
import { PopoverRoot } from "../../ui/anchored-popover";
import { NoticeCorner, ToastBanner } from "../shell/ToastBanner";
import { UsageSection } from "./UsageSection";
import { VoiceSection } from "./VoiceSection";
import { TracingSection } from "./TracingSection";
import { WebSearchSection } from "./WebSearchSection";
import { accountDetail, GeneralSection } from "./GeneralSection";
import { ImSection } from "./ImSection";
import { RemoteSection, relayGuideOpen } from "./RemoteSection";
import { openServerConnectionSheet } from "./ServerConnectionSheet";
import { SecretsSection } from "./SecretsSection";

export { accountDetail };

const SEARCH_HINT: Partial<Record<SettingsSectionId, I18nKey>> = {
  git: "settings.search.git",
  apps: "settings.search.apps",
  automations: "settings.search.automations",
  skills: "settings.search.skills",
  models: "settings.search.models",
  secrets: "settings.search.secrets",
};

const createProjectInSettings = signal(false);
const refreshModelsAction = useFallibleAction<"refresh">();

const refreshModels = async () => {
  await refreshModelsAction.run(
    async () => {
      const ok = await refreshAllAccountLogins();
      return ok ? { ok: true } : { ok: false, error: t("storeMachines.refreshAccountsFailed") };
    },
    { key: "refresh", fallbackError: t("storeMachines.refreshAccountsFailed") },
  );
};

export function PageActions(props: { section: SettingsSectionId }) {
  const plainGitPage = () => props.section === "git" && !worktreesOpen();
  const inSkillDetail = () => props.section === "skills" && Boolean(settingsSkillId());
  const hint = () => {
    if (plainGitPage() || inSkillDetail()) return undefined;
    const key = SEARCH_HINT[props.section];
    return key ? t(key) : undefined;
  };
  return (
    <View class="flex-row items-center gap-1.5">
      <If when={props.section === "models"}>
        <GlassCircleButton
          testID="models-refresh"
          icon="refresh"
          accessibilityLabel={t("settings.action.refreshModels")}
          loading={refreshModelsAction.pending()}
          onPress={() => void refreshModels()}
        />
      </If>
      <If when={hint()}>
        {(text) => (
          <HeaderSearch
            testID={`${props.section}-search`}
            value={settingsQuery()}
            placeholder={text()}
            onChange={(v) => settingsQuery.set(v)}
          />
        )}
      </If>
      <If when={props.section === "projects"}>
        <GlassCircleButton testID="projects-new" icon="plus" accessibilityLabel={t("settings.action.newProject")} onPress={() => createProjectInSettings.set(true)} />
      </If>
      <If when={props.section === "apps"}>
        <AppsPageActions />
      </If>
      <If when={props.section === "machines"}>
        <MachinesPageActions />
      </If>
      <If when={props.section === "git" && worktreesOpen()}>
        <GitPageActions />
      </If>
      <If when={props.section === "automations"}>
        <GlassCircleButton testID="automation-new" icon="plus" accessibilityLabel={t("settings.action.newAutomation")} menu={newAutomationMenu} />
      </If>
      <If when={props.section === "secrets"}>
        <GlassCircleButton testID="secret-new" icon="plus" accessibilityLabel={t("settings.action.newSecret")} onPress={() => secretFormOpen.set(true)} />
      </If>
      <If when={props.section === "remote"}>
        <GlassCircleButton
          testID="pairing-new"
          icon="plus"
          accessibilityLabel={t("settings.action.addDevice")}
          menu={() => [
            { label: t("settings.remote.pairMenuLabel"), symbol: "plus", onSelect: () => void createPairingCode() },
            {
              label: hostConfig()?.source === "this-computer" ? t("settings.account.moveBtn") : t("settings.account.switchBtn"),
              symbol: "server.rack",
              onSelect: () => openServerConnectionSheet(hostConfig()?.source === "this-computer" ? "move" : "switch"),
            },
            { label: t("settings.remote.relayMenuLabel"), symbol: "globe", onSelect: () => relayGuideOpen.set(true) },
          ]}
        />
      </If>
      <If when={props.section === "skills" && !inSkillDetail()}>
        <GlassCircleButton testID="skill-import" icon="plus" accessibilityLabel={t("settings.action.importSkill")} onPress={() => importSkillOpen.set(true)} />
      </If>
    </View>
  );
}

export function SettingsSectionBody(props: { section: SettingsSectionId; onManageAccounts: () => void; onOpen?: (id: SettingsSectionId) => void; viewportHeight?: number }) {
  return (
    <>
      <If when={props.section === "advanced"}>
        <AdvancedSection onOpen={(id) => props.onOpen?.(id)} />
      </If>
      <If when={props.section === "general"}>
        <GeneralSection />
      </If>
      <If when={props.section === "projects"}>
        <ProjectsSection />
      </If>
      <If when={props.section === "usage"}>
        <UsageSection />
      </If>
      <If when={props.section === "models"}>
        <ModelsSection viewportHeight={props.viewportHeight} />
      </If>
      <If when={props.section === "machines"}>
        <MachinesSection onManageAccounts={props.onManageAccounts} />
      </If>
      <If when={props.section === "voice"}>
        <VoiceSection />
      </If>
      <If when={props.section === "automations"}>
        <AutomationsSection />
      </If>
      <If when={props.section === "skills"}>
        <SkillsSection />
      </If>
      <If when={props.section === "git"}>
        <GitSection />
      </If>
      <If when={props.section === "apps"}>
        <AppsSection />
      </If>
      <If when={props.section === "im"}>
        <ImSection />
      </If>
      <If when={props.section === "remote"}>
        <RemoteSection />
      </If>
      <If when={props.section === "web-search"}>
        <WebSearchSection />
      </If>
      <If when={props.section === "tracing"}>
        <TracingSection />
      </If>
      <If when={props.section === "secrets"}>
        <SecretsSection />
      </If>
    </>
  );
}

function SettingsZoomKeys() {
  cleanup(
    keymap.bind(
      {
        [SHORTCUTS.zoomIn.binding]: () => stepZoom(1),
        "mod+=": () => stepZoom(1),
        "mod+shift+plus": () => stepZoom(1),
        "mod+shift+=": () => stepZoom(1),
        [SHORTCUTS.zoomOut.binding]: () => stepZoom(-1),
        "mod+-": () => stepZoom(-1),
        [SHORTCUTS.zoomReset.binding]: resetZoom,
      },
      { when: "always", overFocused: true },
    ),
  );
  return null;
}

export function SettingsWindow() {
  let scroll: ScrollRef | undefined;
  const activeId = () => (settingsSection() === "account" ? "usage" : settingsSection());
  const rawHistory = signal<SettingsSectionId[] | null>(null);
  const history = () => rawHistory() ?? [activeId()];
  const actionsWidth = signal(0);
  const histIdx = signal(0);
  const currentTitle = () => ALL_SETTINGS_NAV_ITEMS.find((s) => s.id === activeId())?.label ?? t("settings.fallbackTitle");
  const activeSubpage = () =>
    resolveSettingsSubpage({
      section: activeId(),
      skillId: settingsSkillId(),
      machineId: settingsMachineId(),
      projectId: settingsProjectId(),
      worktreesOpen: worktreesOpen(),
      skills: bootstrapData()?.skills ?? [],
      machines: bootstrapData()?.machines ?? [],
      projects: activeProjects(),
      labels: {
        skills: t("settings.nav.skills"),
        machines: t("settings.nav.machines"),
        projects: t("settings.nav.projects"),
        git: "Git",
        allWorktrees: t("worktrees.allTitle"),
      },
      formatMachineName: (m) => deviceName(m as never),
      closeSkill: () => {
        settingsSkillId.set("");
        scroll?.scrollTo({ y: 0, animated: false });
      },
      closeMachine: () => {
        settingsMachineId.set("");
        scroll?.scrollTo({ y: 0, animated: false });
      },
      closeProject: () => {
        settingsProjectId.set("");
        scroll?.scrollTo({ y: 0, animated: false });
      },
      closeWorktrees: () => {
        settingsQuery.set("");
        worktreesOpen.set(false);
        scroll?.scrollTo({ y: 0, animated: false });
      },
    });
  const clearOtherSubpages = (target: SettingsSectionId) => {
    if (target !== "skills") settingsSkillId.set("");
    if (target !== "machines") settingsMachineId.set("");
    if (target !== "projects") settingsProjectId.set("");
    if (target !== "git") worktreesOpen.set(false);
  };
  const sidebarSearch = signal("");
  const searching = () => sidebarSearch().trim().length > 0;
  const navItems = () =>
    searching()
      ? [
          ...filterSettingsNavItems(PRIMARY_NAV_ITEMS, sidebarSearch()),
          ...filterSettingsNavItems(ADVANCED_NAV_ITEMS, sidebarSearch(), t("settings.group.advanced")),
        ]
      : [...PRIMARY_NAV_ITEMS, ADVANCED_NAV_ITEM];
  const renderNavItem = (sec: () => SettingsNavItem) => {
    const active = () => activeId() === sec().id || (sec().id === "advanced" && !searching() && isAdvancedSettingsSection(activeId()));
    return (
      <Button
        testID={`settings-nav-${sec().id}`}
        onPressDown={() => navigateTo(sec().id)}
        style={{ borderCurve: "continuous" }}
        class={`h-8 flex-row items-center gap-2.5 rounded-[9px] px-2 ${
          active() ? FILL.selected : "hover:bg-foreground/[0.055]"
        }`}
      >
        <SettingsIconBadge icon={sec().icon} size={22} />
        <Text class="text-[13px] text-foreground">{sec().label}</Text>
      </Button>
    );
  };

  const resetPage = () => {
    settingsQuery.set("");
    appsCategory.set("all");
  };

  const navigateTo = (raw: SettingsSectionId) => {
    const id: SettingsSectionId = raw === "account" ? "usage" : raw;
    clearOtherSubpages(id);
    if (activeId() === id) {
      activeSubpage()?.close();
    } else {
      resetPage();
      const next = history().slice(0, histIdx() + 1);
      next.push(id);
      rawHistory.set(next);
      histIdx.set(next.length - 1);
    }
    setSettingsSection(id);
    loadDataForSection(id);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  const goBack = () => {
    const sub = activeSubpage();
    if (sub) {
      sub.close();
      return;
    }
    const i = histIdx();
    if (i <= 0) return;
    const prev = history()[i - 1]!;
    histIdx.set(i - 1);
    resetPage();
    clearOtherSubpages(prev);
    setSettingsSection(prev);
    loadDataForSection(prev);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  const goForward = () => {
    const i = histIdx();
    const list = history();
    if (i >= list.length - 1) return;
    const next = list[i + 1]!;
    histIdx.set(i + 1);
    resetPage();
    clearOtherSubpages(next);
    setSettingsSection(next);
    loadDataForSection(next);
    scroll?.scrollTo({ y: 0, animated: false });
  };

  const measuredSettingsWidth = linkedSignal(() => {
    settingsOpen();
    appZoom();
    return 0;
  });
  const measuredSettingsHeight = linkedSignal(() => {
    settingsOpen();
    appZoom();
    return 0;
  });
  const settingsWidth = () =>
    measuredSettingsWidth() > 0
      ? measuredSettingsWidth()
      : seedSettingsWidth(windowSize().width, appZoom());
  const settingsHeight = () =>
    measuredSettingsHeight() > 0
      ? measuredSettingsHeight()
      : effectiveZoomedSize(windowSize(), appZoom()).height || SETTINGS_WINDOW_DEFAULT_SIZE.height;
  const layout = () => settingsLayoutMetrics(settingsWidth());

  return (
    <Window
      id="settings"
      open={settingsOpen()}
      onOpenChange={(e) => settingsOpen.set(e.open)}
      onClosePress={() => settingsOpen.set(false)}
      title={t("settings.windowTitle")}
      defaultSize={SETTINGS_WINDOW_DEFAULT_SIZE}
      minSize={SETTINGS_WINDOW_MIN_SIZE}
      backdrop={WINDOW_BACKDROP}
      titleBar={desktopWindowTitleBar(currentPlatformOs())}
    >
      <SettingsZoomKeys />
      <TooltipZoom.Provider value={appZoom}>
        <View
          testID="settings-zoom-surface"
          class="flex-1"
          onLayout={(e) => {
            const nextW = Math.round(e.bounds.size.width);
            if (nextW > 0 && Math.abs(nextW - untracked(measuredSettingsWidth)) >= 1) {
              measuredSettingsWidth.set(nextW);
            }
            const nextH = Math.round(e.bounds.size.height);
            if (nextH > 0 && Math.abs(nextH - untracked(measuredSettingsHeight)) >= 1) {
              measuredSettingsHeight.set(nextH);
            }
          }}
          style={zoomSurfaceStyle(appZoom())}
        >
        <PopoverRoot>
        <View testID="settings-window" class="flex-1 flex-row bg-background">
          <View
            macos={{
              backdrop: {
                material: "sidebar",
                blending: "behindWindow",
                state: "followsWindowActiveState",
              },
            }}
            style={{ width: layout().sidebarWidth }}
            class={`${SIDEBAR_GROUND} border-r-[0.5px] border-sidebar-border shrink-0`}
          >
            <TopBar />
            <TopBarScroll surface="translucent" contentClass="px-2.5 pb-4 gap-3">
              <SearchField
                testID="settings-global-search"
                value={sidebarSearch()}
                placeholder={t("settings.searchPlaceholder")}
                onChange={(v) => sidebarSearch.set(v)}
              />

              <View class="gap-0.5">
                <Each of={navItems()} key={(s) => s.id}>
                  {(sec) => renderNavItem(sec)}
                </Each>
              </View>
            </TopBarScroll>
          </View>

          <View class="flex-1 min-w-0 bg-background">
            <TopBar>
              <View class="h-full w-full items-center">
                <View
                  testID="settings-topbar-content"
                  class={`flex-1 flex-row items-center gap-3 max-w-[1600px] w-full self-center ${layout().compact ? "px-3.5" : settingsWidth() < 760 ? "px-5" : settingsWidth() < 1200 ? "px-6" : "px-8"}`}
                >
                  <NavHistoryPill
                    canBack={Boolean(activeSubpage()) || histIdx() > 0}
                    canForward={histIdx() < history().length - 1}
                    onBack={goBack}
                    onForward={goForward}
                  />
                  <View class="min-w-0 flex-1 flex-row items-center gap-1">
                    <If when={isAdvancedSettingsSection(activeId())}>
                      <Button
                        testID="settings-title-advanced"
                        onPress={() => navigateTo("advanced")}
                        class={`-ml-1.5 h-7 shrink-0 justify-center rounded-[8px] px-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
                      >
                        <Text class="text-[15px] font-medium text-muted-foreground">{t("settings.group.advanced")}</Text>
                      </Button>
                      <Text class="px-0.5 text-[15px] font-normal text-muted-foreground/45" style={{ userSelect: "none" }}>/</Text>
                    </If>
                    <If
                      when={activeSubpage()}
                      else={
                        <Text testID="settings-title" class="min-w-0 shrink text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                          {currentTitle()}
                        </Text>
                      }
                    >
                      {(sub) => (
                        <>
                          <Button
                            testID={sub().backTestID}
                            onPress={() => sub().close()}
                            class={`${isAdvancedSettingsSection(activeId()) ? "" : "-ml-1.5 "}h-7 shrink-0 justify-center rounded-[8px] px-1.5 ${FILL.idle} active:bg-foreground/[0.14]`}
                          >
                            <Text class="text-[15px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {sub().parentLabel}
                            </Text>
                          </Button>
                          <Text class="px-0.5 text-[15px] font-normal text-muted-foreground/45" style={{ userSelect: "none" }}>/</Text>
                          <Text testID="settings-title" class="min-w-0 shrink text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {sub().detailTitle}
                          </Text>
                        </>
                      )}
                    </If>
                  </View>
                  <View class="flex-row items-center" onLayout={(e) => actionsWidth.set(e.bounds.size.width)}>
                  <Each of={[activeId()]} key={(id) => id}>
                    {(id) => <PageActions section={id()} />}
                  </Each>
                  </View>
                </View>
              </View>
            </TopBar>
            <TopBarScroll
              testID="settings-page"
              surface="background"
              ref={(ref) => {
                scroll = ref;
              }}
              contentClass={
                activeId() === "models"
                  ? layout().contentPaddingClass.replace(/\bpb-(?:6|7|8)\b/, "pb-4")
                  : layout().contentPaddingClass
              }
            >
              <If when={activeId() === "models"}>
                <InlineErrorSlot
                  testID="models-refresh-error"
                  compact
                  class="pb-3"
                  message={refreshModelsAction.error()}
                  onRetry={() => void refreshModels()}
                  onDismiss={() => refreshModelsAction.clearError()}
                />
              </If>
              <SettingsSectionBody section={activeId()} onManageAccounts={() => navigateTo("models")} onOpen={navigateTo} viewportHeight={settingsHeight()} />
            </TopBarScroll>
          </View>
        </View>
        <ConnectSheets />
        <GithubCodeSheet />
        <CreateProjectSheet open={createProjectInSettings()} onClose={() => createProjectInSettings.set(false)} />
        <AccountLoginSheet window="settings" />
        <ShortcutsSheet open={shortcutsOpen()} onClose={() => shortcutsOpen.set(false)} />
        <NoticeCorner right={settingsTopBarRightInset(settingsWidth()) + actionsWidth() + 10} room={layout().toastRoom}>
          <If when={settingsOpen()}>
            <ToastBanner />
          </If>
        </NoticeCorner>
        </PopoverRoot>
        </View>
      </TooltipZoom.Provider>
    </Window>
  );
}
