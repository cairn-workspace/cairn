import { computed, platform, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { bootstrapData, closeSettings, settingsOpen } from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { buildIosHeaderBarItem, resolveIosSheetPresentation } from "../mobile/ios-controls";
import {
  resolveNewProjectPhoneSheetLayout,
  resolveNewSecretPhoneSheetLayout,
} from "../mobile/phone-form-sheet";
import {
  createPhoneNav,
  shouldHideInnerSettingsBackLink,
  type PhoneNavPage,
} from "../mobile/phone-nav";
import { buildPhoneNavBarConfig, PHONE_BAR_BUTTON_SIZE_PT } from "../mobile/phone-nav-bar";
import { resolveUiScale } from "../mobile/phone-scale";
import {
  buildPhoneModelsAccountRows,
  resolvePairedDeviceIconName,
  resolvePhoneMachineRuntimeRow,
  resolvePhoneVoiceSelectControl,
} from "../mobile/phone-settings-layout";

const SECTIONS: readonly { id: string; title: string; subtitle: string }[] = [
  { id: "general", title: "通用", subtitle: "账号、语言与更新" },
  { id: "models", title: "模型与账号", subtitle: "AI 提供商与默认模型" },
  { id: "machines", title: "电脑与执行机", subtitle: "已连接电脑与运行状态" },
  { id: "voice", title: "语音输入", subtitle: "识别引擎、模型与语言" },
];

export function PhoneSettingsSheet(props: { viewportWidth: number }) {
  const scale = resolveUiScale(true);
  const nav = createPhoneNav({ kind: "settings_root", title: "设置" });
  const navTick = signal(0);
  const formMode = signal<"project" | "secret" | null>(null);
  const draftName = signal("");
  const sheetPresentation = resolveIosSheetPresentation("form");

  const currentPage = computed<PhoneNavPage>(() => {
    navTick();
    return nav.current();
  });
  const barState = computed(() => {
    navTick();
    return nav.currentBarState();
  });
  const navBarConfig = computed(() => {
    const state = barState();
    return buildPhoneNavBarConfig({
      pageId: `phone-${currentPage().kind}`,
      title: state.title,
      canGoBack: state.canGoBack,
      rightActions: [{ id: "close-settings", label: "完成", sfSymbol: "checkmark" }],
    });
  });
  const closeItem = buildIosHeaderBarItem({
    id: "close-settings",
    label: "完成",
    sfSymbol: "checkmark",
    role: "primary",
  });

  function pushPage(page: PhoneNavPage) {
    nav.push(page);
    navTick.update((n) => n + 1);
  }
  function popPage() {
    nav.pop();
    navTick.update((n) => n + 1);
  }

  const formLayout = computed(() => {
    const canSubmit = draftName().trim().length > 0;
    return formMode() === "secret"
      ? resolveNewSecretPhoneSheetLayout({ canSave: canSubmit, saving: false })
      : resolveNewProjectPhoneSheetLayout({ canCreate: canSubmit, creating: false });
  });
  const machines = computed(() => bootstrapData()?.machines ?? []);
  const machineRowLayout = computed(() => resolvePhoneMachineRuntimeRow(props.viewportWidth));
  const modelRows = computed(() =>
    buildPhoneModelsAccountRows([
      { id: "anthropic", name: "Anthropic", signedInCount: 1, modelCount: 3 },
      { id: "openai", name: "OpenAI", signedInCount: 1, modelCount: 4 },
      { id: "google", name: "Google Gemini", signedInCount: 0, modelCount: 2 },
    ]),
  );
  const voiceControls = [
    resolvePhoneVoiceSelectControl("engine"),
    resolvePhoneVoiceSelectControl("model"),
    resolvePhoneVoiceSelectControl("language"),
  ];
  const sectionId = computed(() => {
    const page = currentPage();
    return page.kind === "settings_section" ? page.section : "";
  });

        <If when={formMode() !== null}>
          <View testID="phone-form-sheet" class="flex-1 bg-background p-4 gap-4">
            <View class="flex-row items-center justify-between">
              <Button
                testID="phone-form-cancel-btn"
                onPress={() => {
                  formMode.set(null);
                  draftName.set("");
                }}
                style={{ minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
              >
                <Text class="text-[15px] text-muted-foreground">{formLayout().topLeft.label}</Text>
              </Button>
              <Text class="text-[17px] font-semibold text-foreground">{formLayout().title}</Text>
              <Button
                testID="phone-form-confirm-btn"
                disabled={formLayout().topRight.disabled}
                onPress={() => {
                  formMode.set(null);
                  draftName.set("");
                }}
                style={{ minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
              >
                <Text class="text-[15px] font-medium text-primary">{formLayout().topRight.label}</Text>
              </Button>
            </View>
            <Input
              testID="phone-form-name-input"
              value={draftName()}
              onChange={(e) => draftName.set(e.value)}
              placeholder={formMode() === "secret" ? "密钥名称" : "项目名称"}
              class="rounded-xl border border-hairline bg-card px-3 text-[16px] text-foreground"
              style={{ minHeight: scale.rowHeightPx }}
            />
            <Text class="text-[12px] text-muted-foreground">
              {sheetPresentation.presentation}
            </Text>
          </View>
        </If>

  return (
    <If when={settingsOpen()}>
      <View
        testID="phone-settings-sheet"
        class="absolute inset-0 bg-background flex-col"
        style={{ zIndex: 40 }}
      >
        <View
          testID="phone-settings-nav-bar"
          class="flex-row items-center justify-between border-b-[0.5px] border-hairline bg-background px-3"
          style={{
            minHeight: Math.max(PHONE_BAR_BUTTON_SIZE_PT, scale.toolbarButtonPx) + 8,
            paddingTop: platform.os === "ios" ? 8 : 6,
            paddingBottom: 6,
          }}
        >
          <View class="w-[72px] items-start">
            <If when={barState().canGoBack && !shouldHideInnerSettingsBackLink(currentPage())}>
              <Button
                testID="phone-settings-back-btn"
                onPress={popPage}
                class="items-center justify-center rounded-lg px-2"
                style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
              >
                <Text class="text-[15px] text-primary">{barState().backLabel ?? "返回"}</Text>
              </Button>
            </If>
          </View>
          <Text
            testID="phone-settings-title"
            class="flex-1 text-center font-semibold text-foreground"
            style={{ fontSize: 17, numberOfLines: 1 }}
          >
            {navBarConfig().title}
          </Text>
          <View class="w-[72px] items-end">
            <Button
              testID="phone-settings-done-btn"
              onPress={() => closeSettings()}
              class="items-center justify-center rounded-lg px-2"
              style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
            >
              <Text class="text-[15px] font-medium text-primary">{closeItem.label}</Text>
            </Button>
          </View>
        </View>

        <If when={formMode() === null}>
          <AppScroll class="flex-1" contentClass="p-4 gap-3">
            <If when={currentPage().kind === "settings_root"}>
              <View class="gap-2">
                <For each={SECTIONS}>
                  {(sec) => (
                    <Button
                      testID={`phone-settings-row-${sec.id}`}
                      onPress={() =>
                        pushPage({ kind: "settings_section", section: sec.id, title: sec.title })
                      }
                      class="w-full flex-row items-center justify-between rounded-xl border border-hairline bg-card px-4"
                      style={{ minHeight: scale.rowHeightPx + 8 }}
                    >
                      <View class="flex-1 gap-0.5">
                        <Text class="text-[16px] font-medium text-foreground">{sec.title}</Text>
                        <Text class="text-[13px] text-muted-foreground">{sec.subtitle}</Text>
                      </View>
                      <Text class="text-[15px] text-muted-foreground">›</Text>
                    </Button>
                  )}
                </For>
                <View class="flex-row gap-2 pt-2">
                  <Button
                    testID="phone-new-project-btn"
                    onPress={() => formMode.set("project")}
                    class="flex-1 items-center justify-center rounded-xl border border-hairline bg-card px-3"
                    style={{ minHeight: scale.rowHeightPx }}
                  >
                    <Text class="text-[15px] font-medium text-foreground">新建项目</Text>
                  </Button>
                  <Button
                    testID="phone-new-secret-btn"
                    onPress={() => formMode.set("secret")}
                    class="flex-1 items-center justify-center rounded-xl border border-hairline bg-card px-3"
                    style={{ minHeight: scale.rowHeightPx }}
                  >
                    <Text class="text-[15px] font-medium text-foreground">新建密钥</Text>
                  </Button>
                </View>
              </View>
            </If>
            <If when={sectionId() === "general"}>
              <View testID="phone-settings-general" class="rounded-xl border border-hairline bg-card p-4 gap-2">
                <Text class="text-[16px] font-medium text-foreground">
                  {bootstrapData()?.user?.displayName ?? bootstrapData()?.user?.name ?? "Cairn 用户"}
                </Text>
                <Text class="text-[13px] text-muted-foreground">
                  {bootstrapData()?.githubLogin ? `GitHub · ${bootstrapData()?.githubLogin}` : "已连接"}
                </Text>
              </View>
            </If>
            <If when={sectionId() === "models"}>
              <View testID="phone-settings-models" class="gap-2">
                <For each={modelRows()}>
                  {(row) => (
                    <View
                      class="flex-row items-center justify-between rounded-xl border border-hairline bg-card px-4"
                      style={{ minHeight: row.rowMinHeightPt }}
                    >
                      <Text class="text-foreground font-medium" style={{ fontSize: row.titleFontPx }}>
                        {row.title}
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: row.subtitleFontPx }}>
                        {row.detailLabel}
                      </Text>
                    </View>
                  )}
                </For>
              </View>
            </If>
            <If when={sectionId() === "machines"}>
              <View testID="phone-settings-machines" class="gap-2">
                <For each={machines()}>
                  {(m) => (
                    <View
                      class="rounded-xl border border-hairline bg-card"
                      style={{ padding: machineRowLayout().rowPaddingPt, gap: machineRowLayout().rowGapPt }}
                    >
                      <View class="flex-row items-center justify-between">
                        <Text class="text-[16px] font-medium text-foreground">{m.name}</Text>
                        <Text class="text-[13px] text-muted-foreground">
                          {`${resolvePairedDeviceIconName(m.capabilities?.osPlatform ?? m.kind)} · ${m.online ? "在线" : "离线"}`}
                        </Text>
                      </View>
                    </View>
                  )}
                </For>
              </View>
            </If>
            <If when={sectionId() === "voice"}>
              <View testID="phone-settings-voice" class="gap-2">
                <For each={voiceControls}>
                  {(ctrl) => (
                    <View
                      class="flex-row items-center justify-between rounded-xl border border-hairline bg-card px-4"
                      style={{ minHeight: ctrl.minHeightPt }}
                    >
                      <Text class="text-[15px] text-foreground">{ctrl.field}</Text>
                      <Text class="text-[13px] text-muted-foreground">{ctrl.controlKind}</Text>
                    </View>
                  )}
                </For>
              </View>
            </If>
          </AppScroll>
        </If>
      </View>
    </If>
  );
}
