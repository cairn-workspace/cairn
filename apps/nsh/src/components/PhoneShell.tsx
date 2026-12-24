import { computed, effect, lifecycle, platform, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  activeView,
  bootstrapData,
  connectAndBootstrap,
  messages,
  needsPairing,
  onboardingOpen,
  openSettings,
  reconnect,
  selectView,
  sendingMessage,
  settingsOpen,
  submitMessage,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import {
  computeAndroidEdgeToEdgePadding,
  createAndroidBackDispatcher,
  resolveAndroidSurfaceFallback,
  resolveAndroidTypeSize,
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
  advancePhoneOnboardingStep,
  resolvePhoneOnboardingSteps,
  resolvePhoneServerConnectLayout,
  type PhoneOnboardingStepId,
} from "../mobile/phone-onboarding";
import {
  buildPhoneTaskMoreMenu,
  resolvePhonePanelLayout,
  resolvePhoneQuestionCardLayout,
  resolvePhoneStartPageSpacing,
  resolvePhoneTaskChrome,
} from "../mobile/phone-room";
import { resolveUiScale } from "../mobile/phone-scale";
import { PhoneSettingsSheet } from "./PhoneSettingsSheet";


function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

export function PhoneShell() {
  void connectAndBootstrap();
  effect(() => {
    if (lifecycle() === "active") untracked(() => void reconnect());
  });

  const viewport = signal({ width: 390, height: 844 });
  const drawerTick = signal(0);
  const composerText = signal("");
  const onboardingStep = signal<PhoneOnboardingStepId>("connect_computer");

  const scale = resolveUiScale(true);
  const startSpacing = resolvePhoneStartPageSpacing();
  const taskChrome = resolvePhoneTaskChrome();
  const questionLayout = resolvePhoneQuestionCardLayout();
  const tasksPanelLayout = resolvePhonePanelLayout("tasks");
  const serverConnectLayout = resolvePhoneServerConnectLayout();
  const controlBackend = resolveIosControlBackend(platform.os);
  const androidSurface = resolveAndroidSurfaceFallback("composer", false);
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
      hasText: composerText().trim().length > 0,
      recording: false,
    }),
  );
  const modelMenuNodes = computed(() =>
    buildPhoneModelMenu({
      providers: [
        {
          id: "anthropic",
          label: "Anthropic",
          models: [{ id: "claude-sonnet", label: "Claude Sonnet" }],
        },
      ],
      selectedProviderId: "anthropic",
      selectedModelId: "claude-sonnet",
      onSelectModel: () => {},
    }),
  );
  const taskMoreMenu = computed(() =>
    buildPhoneTaskMoreMenu({
      accounts: [{ id: "default", label: "默认账号", selected: true }],
      currentAccountId: "default",
      onSwitchAccount: () => {},
      onRename: () => {},
      onCopyLink: () => {},
      onDelete: () => {},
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
  const visibleMessages = computed(() =>
    messages()
      .map((m) => ({ id: m.id, role: m.role, text: extractMessageText(m.content) }))
      .filter((m) => m.text.trim().length > 0),
  );
  void homeChrome;
  void controlBackend;
  void androidSurface;
  void tasksPanelLayout;
  void questionLayout;
  void taskChrome;
  void modelMenuNodes;
  void taskMoreMenu;
  void iosMenuPreview;

  async function handleSend() {
    const text = composerText().trim();
    if (!text || sendingMessage()) return;
    composerText.set("");
    await submitMessage(text);
  }

  return (
    <View
      testID="phone-shell-root"
      class="flex-1 bg-background flex-col"
      onLayout={(e) => {
        if (e.bounds.size.width > 0 && e.bounds.size.height > 0) viewport.set(e.bounds.size);
      }}
      style={{
        paddingTop: platform.os === "android" ? androidEdgePadding.top : 0,
        paddingBottom: platform.os === "android" ? androidEdgePadding.bottom : 0,
      }}
    >
      <If when={needsPairing() || onboardingOpen()}>
        <View
          testID="phone-onboarding-view"
          class="flex-1 bg-background justify-center"
          style={{
            paddingHorizontal: serverConnectLayout.horizontalPaddingPt,
            gap: serverConnectLayout.fieldGapPt,
          }}
        >
          <Text
            class="font-semibold text-foreground"
            style={{ fontSize: platform.os === "android" ? resolveAndroidTypeSize("title") : scale.titleFontPx }}
          >
            欢迎使用 Cairn
          </Text>
          <View class="gap-2">
            {onboardingSteps().map((step) => (
                <View
                  class="flex-row items-center justify-between rounded-xl border border-hairline bg-card px-4"
                  style={{ minHeight: serverConnectLayout.buttonMinHeightPt }}
                >
                  <Text class="text-[16px] text-foreground">{step.title}</Text>
                  <Text class="text-[13px] text-muted-foreground">
                    {onboardingStep() === step.id ? "当前" : step.required ? "必选" : "可选"}
                  </Text>
                </View>
              ))}
          </View>
          <Button
            testID="phone-onboarding-next-btn"
            onPress={() => {
              const next = advancePhoneOnboardingStep(onboardingStep());
              if (next !== "done") onboardingStep.set(next);
            }}
            class="items-center justify-center rounded-xl bg-primary px-4"
            style={{ minHeight: serverConnectLayout.buttonMinHeightPt }}
          >
            <Text class="text-[16px] font-medium text-primary-foreground">继续</Text>
          </Button>
        </View>
      </If>

      <If when={!needsPairing() && !onboardingOpen()}>
        <View
          testID="phone-nav-bar"
          class="flex-row items-center justify-between border-b-[0.5px] border-hairline bg-background px-2"
          style={{
            minHeight: Math.max(PHONE_BAR_BUTTON_SIZE_PT, scale.toolbarButtonPx) + 8,
            paddingTop: 6,
            paddingBottom: 6,
          }}
        >
          <Button
            testID="phone-drawer-btn"
            accessibilityLabel="打开列表"
            onPress={() => {
              if (edgeAction() === "nav_pop") selectView({ kind: "coordinator" });
              else openDrawer();
            }}
            class="items-center justify-center rounded-lg"
            style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
          >
            <Text class="text-[18px] text-foreground">{navBarConfig().canGoBack ? "‹" : "☰"}</Text>
          </Button>
          <Text
            testID="phone-nav-title"
            class="flex-1 text-center font-semibold text-foreground"
            style={{ fontSize: 17, numberOfLines: 1 }}
          >
            {navBarConfig().title}
          </Text>
          <Button
            testID="phone-settings-btn"
            accessibilityLabel="打开设置"
            onPress={() => openSettings()}
            class="items-center justify-center rounded-lg"
            style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
          >
            <Text class="text-[15px] text-primary">设置</Text>
          </Button>
        </View>

        <AppScroll
          class="flex-1"
          contentClass="flex-1"
          style={{ paddingHorizontal: scale.pageMarginPx }}
        >
          <If when={visibleMessages().length === 0}>
            <View
              testID="phone-empty-start"
              class="flex-1 justify-center items-center"
              style={{ paddingTop: startSpacing.greetingToSuggestionGapPt, gap: startSpacing.suggestionGapPt }}
            >
              <Text class="text-[22px] font-semibold text-foreground">Cairn 协调者</Text>
              <Text class="text-center text-[15px] text-muted-foreground">
                {"发一条消息开始对话，或点左上角打开项目列表。"}
              </Text>
            </View>
          </If>
          <If when={visibleMessages().length > 0}>
            <View testID="phone-message-list" class="py-4 gap-3">
              {visibleMessages().map((msg) => (
                  <View
                    class={`rounded-2xl px-3.5 py-2.5 ${msg.role === "user" ? "bg-primary self-end" : "bg-card border border-hairline self-start"}`}
                    style={{ maxWidth: Math.round(viewport().width * 0.82) }}
                  >
                    <Text
                      class={msg.role === "user" ? "text-primary-foreground" : "text-foreground"}
                      style={{ fontSize: scale.bodyFontPx, lineHeight: scale.bodyLineHeightPx }}
                    >
                      {msg.text}
                    </Text>
                  </View>
                ))}
            </View>
          </If>
        </AppScroll>

        <View
          testID="phone-composer-bar"
          class="flex-row items-center gap-2 border-t-[0.5px] border-hairline bg-background px-3 py-2"
          style={{ minHeight: composerLayout().minHeightPt + 12 }}
        >
          <Input
            testID="phone-composer-input"
            value={composerText()}
            onChange={(e) => composerText.set(e.value)}
            placeholder="发消息给 Cairn…"
            class="flex-1 rounded-full border border-hairline bg-card px-4 text-[16px] text-foreground"
            style={{ minHeight: composerLayout().minHeightPt }}
          />
          <Button
            testID="phone-composer-send-btn"
            disabled={sendingMessage() || composerText().trim().length === 0}
            onPress={() => void handleSend()}
            class="items-center justify-center rounded-full bg-primary px-3"
            style={{
              minWidth: composerLayout().sendButtonPt,
              minHeight: composerLayout().sendButtonPt,
            }}
          >
            <Text class="text-[14px] font-medium text-primary-foreground">
              {composerLayout().primaryTrailingAction === "send" ? "发送" : "语音"}
            </Text>
          </Button>
        </View>
      </If>

      <If when={drawerOpen()}>
        <View testID="phone-drawer-overlay" class="absolute inset-0 flex-row" style={{ zIndex: 30 }}>
          <View
            testID="phone-drawer-panel"
            class="h-full bg-card border-r-[0.5px] border-hairline flex-col"
            style={{ width: drawer().drawerWidth() }}
          >
            <View class="flex-row items-center justify-between border-b-[0.5px] border-hairline px-4 py-3">
              <Text class="text-[18px] font-semibold text-foreground">项目与对话</Text>
              <Button
                testID="phone-drawer-close-btn"
                onPress={() => backDispatcher.handleBackPress()}
                class="items-center justify-center rounded-lg"
                style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
              >
                <Text class="text-[15px] text-primary">关闭</Text>
              </Button>
            </View>
            <AppScroll class="flex-1" contentClass="p-3 gap-2">
              <Button
                testID="phone-drawer-coordinator-btn"
                onPress={() => {
                  selectView({ kind: "coordinator" });
                  closeDrawer();
                }}
                class="w-full rounded-xl bg-background px-3.5 justify-center"
                style={{ minHeight: scale.rowHeightPx }}
              >
                <Text class="text-[16px] font-medium text-foreground">Cairn 协调者</Text>
              </Button>
              {projects().map((proj) => (
                  <Button
                    testID={`phone-drawer-project-${proj.id}`}
                    onPress={() => {
                      selectView({ kind: "project", projectId: proj.id });
                      closeDrawer();
                    }}
                    class="w-full rounded-xl bg-background px-3.5 justify-center"
                    style={{ minHeight: scale.rowHeightPx }}
                  >
                    <Text class="text-[16px] text-foreground">{proj.name}</Text>
                  </Button>
                ))}
            </AppScroll>
          </View>
          <Button
            testID="phone-drawer-backdrop"
            onPress={closeDrawer}
            class="flex-1 bg-foreground/25"
          />
        </View>
      </If>

      <PhoneSettingsSheet viewportWidth={viewport().width} />
    </View>
  );
}
