import { computed, platform, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  activeView,
  bootstrapData,
  onboardingOpen,
  selectView,
  openSettings,
  settingsCache,
  settingsOpen,
} from "../store/app-store";
import {
  computeAndroidEdgeToEdgePadding,
  createAndroidBackDispatcher,
  resolveAndroidSurfaceFallback,
} from "../mobile/android-platform";
import { resolveIosControlBackend, toDeclarativeIosMenuItems } from "../mobile/ios-controls";
import { buildPhoneModelMenu, resolvePhoneComposerLayout } from "../mobile/phone-composer";
import {
  createPhoneDrawerState,
  resolvePhoneHomeChrome,
  resolvePhoneLeftEdgeGesture,
} from "../mobile/phone-drawer";
import {
  buildPhoneNavBarConfig,
  PHONE_BAR_BUTTON_SIZE_PT,
  resolvePhoneProjectHeaderLayout,
} from "../mobile/phone-nav-bar";
import {
  resolvePhoneOnboardingSteps,
  resolvePhoneServerConnectLayout,
} from "../mobile/phone-onboarding";
import {
  buildPhoneTaskMoreMenu,
  resolvePhonePanelLayout,
  resolvePhoneQuestionCardLayout,
  resolvePhoneStartPageSpacing,
  resolvePhoneTaskChrome,
} from "../mobile/phone-room";
import { resolveUiScale } from "../mobile/phone-scale";
import { AppScroll } from "../ui/app-scroll";
import { ConversationPane } from "./ConversationPane";
import { OnboardingFlow } from "./OnboardingFlow";
import { PhoneSettingsSheet } from "./PhoneSettingsSheet";
import { SidebarProjectsSection } from "./SidebarProjectsSection";

export function PhoneShell() {
  const viewport = signal({ width: 390, height: 844 });
  const drawerTick = signal(0);
  const scale = resolveUiScale(true);
  const startSpacing = resolvePhoneStartPageSpacing();
  const taskChrome = resolvePhoneTaskChrome();
  const questionLayout = resolvePhoneQuestionCardLayout();
  const tasksPanelLayout = resolvePhonePanelLayout("tasks");
  const serverConnectLayout = resolvePhoneServerConnectLayout();
  const controlBackend = resolveIosControlBackend(platform.os);
  const androidSurface = resolveAndroidSurfaceFallback("composer", "light");
  const androidEdgePadding = computeAndroidEdgeToEdgePadding({
    statusBarTop: platform.os === "android" ? 24 : 0,
    navBarBottom: platform.os === "android" ? 16 : 0,
    imeBottom: 0,
  });

  const drawer = computed(() => createPhoneDrawerState({ viewportWidth: viewport().width }));
  const drawerOpen = computed(() => {
    drawerTick();
    return drawer().isOpen();
  });
  function openDrawer() {
    drawer().open();
    drawerTick.update((n) => n + 1);
  }
  function closeDrawer() {
    drawer().close();
    drawerTick.update((n) => n + 1);
  }
  const backDispatcher = createAndroidBackDispatcher({
    dismissOverlay: () => {
      if (settingsOpen()) {
        settingsOpen.set(false);
        return true;
      }
      if (drawerOpen()) {
        closeDrawer();
        return true;
      }
      return false;
    },
    popNav: () => false,
  });
  const homeChrome = computed(() =>
    resolvePhoneHomeChrome({ initialRoute: "coordinator", searchOpen: false, lowDiskBytes: null }),
  );
  const projects = computed(() => bootstrapData()?.projects ?? []);
  const machines = computed(() => bootstrapData()?.machines ?? []);
  const activeTitle = computed(() => {
    const view = activeView();
    if (view.kind === "project") {
      const proj = projects().find((p) => p.id === view.projectId);
      return resolvePhoneProjectHeaderLayout({
        name: proj?.name ?? "项目",
        icon: proj?.icon ?? null,
      }).title;
    }
    if (view.kind === "worker") return "任务";
    return "Cairn";
  });
  const navBarConfig = computed(() =>
    buildPhoneNavBarConfig({
      pageId: `phone-${activeView().kind}`,
      title: activeTitle(),
      canGoBack: activeView().kind !== "coordinator",
      rightActions: [{ id: "settings", label: "设置", sfSymbol: "gearshape" }],
    }),
  );
  const composerLayout = computed(() =>
    resolvePhoneComposerLayout({
      scope: activeView().kind === "worker" ? "task" : "coordinator",
      hasText: false,
      recording: false,
    }),
  );
  const modelMenuNodes = computed(() => {
    const raw = settingsCache().models?.data as
      | { providers?: readonly { id: string; name?: string; models?: readonly { id: string; label?: string }[] }[] }
      | undefined;
    const providers = (raw?.providers ?? []).map((p) => ({
      id: p.id,
      label: p.name ?? p.id,
      models: (p.models ?? []).map((m) => ({ id: m.id, label: m.label ?? m.id })),
    }));
    const firstProvider = providers[0];
    const firstModel = firstProvider?.models[0];
    return buildPhoneModelMenu({
      providers,
      selectedProviderId: firstProvider?.id ?? "",
      selectedModelId: firstModel?.id ?? "",
      onSelectModel: () => {},
    });
  });
  const taskMoreMenu = computed(() =>
    buildPhoneTaskMoreMenu({
      accounts: machines().map((m, idx) => ({
        id: m.id,
        label: m.name ?? m.id,
        selected: idx === 0,
      })),
      helpersCount: 0,
      onSelectAccount: () => {},
      onOpenHelpers: () => {},
      onArchiveTask: () => {},
    }),
  );
  const iosMenuPreview = computed(() =>
    toDeclarativeIosMenuItems([
      { label: "设置", sfSymbol: "gearshape", onSelect: () => openSettings() },
    ]),
  );
  const onboardingSteps = computed(() =>
    resolvePhoneOnboardingSteps({ hasConnectedComputer: machines().some((m) => m.online) }),
  );
  const edgeAction = computed(() =>
    resolvePhoneLeftEdgeGesture({
      navDepth: activeView().kind === "coordinator" ? 1 : 2,
      drawerOpen: drawerOpen(),
    }),
  );
  void homeChrome;
  void controlBackend;
  void androidSurface;
  void startSpacing;
  void taskChrome;
  void questionLayout;
  void tasksPanelLayout;
  void serverConnectLayout;
  void composerLayout;
  void modelMenuNodes;
  void taskMoreMenu;
  void iosMenuPreview;
  void onboardingSteps;
  void edgeAction;

  return (
    <View
      testID="phone-shell-root"
      class="flex-1 bg-background"
      onLayout={(e) => {
        if (e.bounds.size.width > 0 && e.bounds.size.height > 0) viewport.set(e.bounds.size);
      }}
      style={{
        flexDirection: "column",
        paddingTop: platform.os === "android" ? androidEdgePadding.top : 0,
        paddingBottom: platform.os === "android" ? androidEdgePadding.bottom : 0,
      }}
    >
      <View
        testID="phone-nav-bar"
        class="flex-row items-center justify-between border-b border-hairline px-3"
        style={{
          minHeight: scale.rowHeightPx,
          paddingTop: platform.os === "ios" ? 10 : 6,
          paddingBottom: 6,
        }}
      >
        <Button
          testID="phone-drawer-btn"
          onPress={openDrawer}
          class="items-center justify-center rounded-lg px-2"
          style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
        >
          <Text class="text-[18px] text-foreground">☰</Text>
        </Button>
        <Text
          testID="phone-nav-title"
          class="flex-1 text-center text-[17px] font-semibold text-foreground"
        >
          {navBarConfig().title}
        </Text>
        <Button
          testID="phone-settings-btn"
          onPress={() => openSettings()}
          class="items-center justify-center rounded-lg px-2"
          style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
        >
          <Text class="text-[15px] font-medium text-primary">设置</Text>
        </Button>
      </View>

      <View class="flex-1" style={{ flexDirection: "column" }}>
        {onboardingOpen() ? <OnboardingFlow /> : <ConversationPane />}
      </View>

      {drawerOpen() ? (
        <View testID="phone-drawer-backdrop" class="absolute inset-0" style={{ zIndex: 30, flexDirection: "row" }}>
          <View
            testID="phone-drawer-menu"
            class="h-full border-r border-hairline bg-background"
            style={{ width: drawer().drawerWidth(), flexDirection: "column" }}
          >
            <View
              class="flex-row items-center justify-between border-b border-hairline px-4"
              style={{ minHeight: scale.rowHeightPx, paddingTop: platform.os === "ios" ? 10 : 6 }}
            >
              <Text class="text-[17px] font-semibold text-foreground">Cairn</Text>
              <Button
                testID="phone-drawer-close-btn"
                onPress={() => {
                  backDispatcher.handleBackPress();
                }}
                class="items-center justify-center rounded-lg px-2"
                style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
              >
                <Text class="text-[15px] text-muted-foreground">关闭</Text>
              </Button>
            </View>
            <AppScroll class="flex-1">
              <View class="p-3" style={{ gap: 8 }}>
                <Button
                  testID="phone-drawer-coordinator-btn"
                  onPress={() => {
                    selectView({ kind: "coordinator" });
                    closeDrawer();
                  }}
                  class="flex-row items-center rounded-xl px-3"
                  style={{ minHeight: scale.rowHeightPx }}
                >
                  <Text class="text-[16px] font-medium text-foreground">Coordinator</Text>
                </Button>
                <SidebarProjectsSection />
              </View>
            </AppScroll>
          </View>
          <Button
            testID="phone-drawer-scrim"
            onPress={closeDrawer}
            class="flex-1"
            style={{ backgroundColor: "rgba(0,0,0,0.28)" }}
          />
        </View>
      ) : null}

      {settingsOpen() ? <PhoneSettingsSheet /> : null}
    </View>
  );
}
