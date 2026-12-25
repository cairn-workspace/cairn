import { computed, platform, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { SettingsSectionId } from "../api/types";
import { bootstrapData, settingsCache, settingsOpen, settingsSection } from "../store/app-store";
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
import { PHONE_SCALE } from "../mobile/phone-scale";
import {
  buildPhoneModelsAccountRows,
  resolvePairedDeviceIconName,
  resolvePhoneMachineRuntimeRow,
  resolvePhoneVoiceSelectControl,
} from "../mobile/phone-settings-layout";
import { MachinesSection } from "./MachinesSection";
import { ModelsSection } from "./ModelsSection";
import { loadDataForSection, NAV_GROUPS } from "./SettingsWindow";
import { VoiceSection } from "./VoiceSection";

export function PhoneSettingsSheet() {
  const nav = createPhoneNav({ kind: "settings_root", title: "设置" });
  const navTick = signal(0);
  const activeSection = signal<SettingsSectionId | null>(null);
  const currentPage = computed<PhoneNavPage>(() => {
    navTick();
    return nav.current();
  });
  const navState = computed(() => {
    navTick();
    return nav.currentBarState();
  });
  const navBarConfig = computed(() => {
    const state = navState();
    return buildPhoneNavBarConfig({
      pageId: `phone-${currentPage().kind}`,
      title: state.title,
      canGoBack: state.canGoBack,
      rightActions: [{ id: "close-settings", label: "完成", sfSymbol: "checkmark" }],
    });
  });
  const closeItem = buildIosHeaderBarItem({
    id: "close-settings",
    title: "完成",
    sfSymbol: "checkmark",
    role: "primary",
  });
  const sheetPresentation = resolveIosSheetPresentation("form");
  const projectSheetLayout = computed(() =>
    resolveNewProjectPhoneSheetLayout({ canCreate: false, creating: false }),
  );
  const secretSheetLayout = computed(() =>
    resolveNewSecretPhoneSheetLayout({ canSave: false, saving: false }),
  );
  const modelAccountRows = computed(() => {
    const raw = settingsCache().models?.data as
      | { providers?: readonly { id?: string; name?: string; enabled?: boolean; models?: readonly unknown[] }[] }
      | undefined;
    const providers = raw?.providers ?? [];
    return buildPhoneModelsAccountRows(
      providers.map((p, idx) => ({
        id: p.id ?? `provider-${idx}`,
        name: p.name ?? p.id ?? "Provider",
        signedInCount: p.enabled === false ? 0 : 1,
        modelCount: Math.max(1, p.models?.length ?? 1),
      })),
    );
  });
  const machineRowLayout = computed(() => resolvePhoneMachineRuntimeRow(390));
  const voiceControls = computed(() => [
    resolvePhoneVoiceSelectControl("install_to"),
    resolvePhoneVoiceSelectControl("engine"),
    resolvePhoneVoiceSelectControl("model"),
    resolvePhoneVoiceSelectControl("language"),
  ]);
  const machines = computed(() => bootstrapData()?.machines ?? []);

  function pushSection(id: SettingsSectionId, title: string) {
    settingsSection.set(id);
    activeSection.set(id);
    loadDataForSection(id);
    nav.push({ kind: "settings_section", section: id, title });
    navTick.update((n) => n + 1);
  }
  function popPage() {
    const popped = nav.pop();
    navTick.update((n) => n + 1);
    if (!popped.popped) {
      activeSection.set(null);
      settingsOpen.set(false);
    } else if (nav.current().kind === "settings_root") {
      activeSection.set(null);
    }
  }
  void sheetPresentation;
  void projectSheetLayout;
  void secretSheetLayout;
  void modelAccountRows;
  void machineRowLayout;
  void voiceControls;

  return (
    <View
      testID="phone-settings-modal"
      class="absolute inset-0 bg-background"
      style={{ zIndex: 40, flexDirection: "column" }}
    >
      <View
        class="flex-row items-center justify-between border-b border-hairline px-3"
        style={{
          minHeight: PHONE_SCALE.rowHeightPx,
          paddingTop: platform.os === "ios" ? 12 : 8,
          paddingBottom: 8,
        }}
      >
        <View style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, alignItems: "flex-start" }}>
          {navBarConfig().canGoBack ? (
            <Button
              testID="phone-settings-back-btn"
              onPress={popPage}
              class="items-center justify-center rounded-lg px-2"
              style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
            >
              <Text class="text-[15px] font-medium text-primary">返回</Text>
            </Button>
          ) : null}
        </View>
        <Text
          testID="phone-settings-title"
          class="flex-1 text-center text-[17px] font-semibold text-foreground"
        >
          {navBarConfig().title}
        </Text>
        <View style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, alignItems: "flex-end" }}>
          <Button
            testID="phone-settings-done-btn"
            onPress={() => settingsOpen.set(false)}
            class="items-center justify-center rounded-lg px-2"
            style={{ minWidth: PHONE_BAR_BUTTON_SIZE_PT, minHeight: PHONE_BAR_BUTTON_SIZE_PT }}
          >
            <Text class="text-[15px] font-medium text-primary">{closeItem.title}</Text>
          </Button>
        </View>
      </View>

      <AppScroll class="flex-1">
        <View class="p-4" style={{ gap: 14 }}>
          {currentPage().kind === "settings_root" ? (
            <View testID="phone-settings-list" style={{ gap: 16 }}>
              {NAV_GROUPS.map((group) => (
                <View style={{ gap: 6 }}>
                  <Text class="px-1 text-[13px] font-medium text-muted-foreground">
                    {group.title}
                  </Text>
                  {group.items.map((item) => (
                    <Button
                      testID={`phone-settings-row-${item.id}`}
                      onPress={() => pushSection(item.id, item.label)}
                      class="flex-row items-center justify-between rounded-xl border border-hairline bg-card px-4"
                      style={{ minHeight: PHONE_SCALE.rowHeightPx }}
                    >
                      <Text class="text-[16px] text-foreground">{item.label}</Text>
                      <Text class="text-[14px] text-muted-foreground">›</Text>
                    </Button>
                  ))}
                </View>
              ))}
            </View>
          ) : null}

          {activeSection() === "models" ? (
            <View testID="phone-settings-models" style={{ gap: 10 }}>
              <ModelsSection />
            </View>
          ) : null}

          {activeSection() === "machines" ? (
            <View testID="phone-settings-machines" style={{ gap: 10 }}>
              <MachinesSection onManageAccounts={() => pushSection("models", "模型与账号")} />
            </View>
          ) : null}

          {activeSection() === "voice" ? (
            <View testID="phone-settings-voice" style={{ gap: 10 }}>
              <VoiceSection />
            </View>
          ) : null}

          {activeSection() &&
          activeSection() !== "models" &&
          activeSection() !== "machines" &&
          activeSection() !== "voice" ? (
            <View testID={`phone-settings-detail-${activeSection()}`} style={{ gap: 10 }}>
              <View class="rounded-xl border border-hairline bg-card p-4" style={{ gap: 8 }}>
                <Text class="text-[16px] font-medium text-foreground">{navBarConfig().title}</Text>
                <Text class="text-[14px] text-muted-foreground">
                  {`已连接设备 ${machines().length} 台${
                    machines()[0]
                      ? ` · ${resolvePairedDeviceIconName(machines()[0].capabilities?.osPlatform ?? machines()[0].kind ?? "unknown")}`
                      : ""
                  } · ${shouldHideInnerSettingsBackLink(currentPage()) ? "原生返回栈" : "根页面"}`}
                </Text>
              </View>
            </View>
          ) : null}
        </View>
      </AppScroll>
    </View>
  );
}
