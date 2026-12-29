import { colorScheme, Text, View, windowSize } from "nsh";
import { Button, Sheet } from "nsh/base";
import type { SettingsSectionId } from "../../api/types";
import { accountDetail, PageActions, SettingsSectionBody } from "../../components/SettingsWindow";
import { t } from "../../i18n";
import { barTop, footRoom } from "../../lib/phone";
import { ADVANCED_NAV_ITEM, ADVANCED_NAV_ITEMS, ALL_SETTINGS_NAV_ITEMS, PRIMARY_NAV_ITEMS, type SettingsNavItem } from "../../lib/settings-nav";
import { bootstrapData, openSettings } from "../../store/app-store";
import { loadDataForSection } from "../../store/settings-section-data";
import { AccountFace } from "../../ui/account-face";
import { AppScroll } from "../../ui/app-scroll";
import { Icon } from "../../ui/icons";
import { SettingsIconBadge } from "../../ui/primitives";
import { TopBar, TopBarScroll } from "../../ui/top-bar";

const ACCOUNT_SECTION_IDS = new Set<SettingsSectionId>(["general", "models", "machines", "remote", "apps", "skills", "automations", "projects"]);
const ACCOUNT_NAV_ITEMS: readonly SettingsNavItem[] = PRIMARY_NAV_ITEMS.filter((item) => ACCOUNT_SECTION_IDS.has(item.id));
const USAGE_NAV_ITEM: SettingsNavItem = PRIMARY_NAV_ITEMS.find((item) => item.id === "usage")!;

function Title(props: { text: string }) {
  return (
    <Text class="min-w-0 flex-1 pl-3 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
      {props.text}
    </Text>
  );
}

function SheetRow(props: { item: SettingsNavItem; last?: boolean; trailing?: string }) {
  return (
    <Button
      testID={`settings-nav-${props.item.id}`}
      onPress={() => openSettings(props.item.id)}
      class={`min-h-[48px] flex-row items-center gap-3 px-3.5 py-2.5 active:bg-foreground/[0.08] ${props.last ? "" : "border-b-[0.5px] border-hairline"}`}
    >
      <SettingsIconBadge icon={props.item.icon} size={28} />
      <Text class="min-w-0 flex-1 text-[15px] text-foreground" style={{ numberOfLines: 1 }}>
        {props.item.label}
      </Text>
      <If when={Boolean(props.trailing)}>
        <Text class="text-[13px] text-muted-foreground tabular-nums">{props.trailing}</Text>
      </If>
      <Icon name="chevron-right" size={16} tone="muted" />
    </Button>
  );
}

export function PhoneSettingsSheet(props: { open: boolean; onClose: () => void }) {
  const user = () => bootstrapData()?.user;
  const name = () => user()?.displayName ?? user()?.name ?? "Cairn";
  const dark = () => colorScheme() === "dark";
  const cardBg = () => (dark() ? "#1C1C1E" : undefined);
  const cardClass = () => (dark() ? "overflow-hidden rounded-[16px]" : "overflow-hidden rounded-[16px] bg-foreground/[0.045]");
  const providerCount = () => bootstrapData()?.providers?.providers?.length ?? 0;
  const extraStatus = () => (providerCount() > 0 ? String(providerCount()) : t("settings.usage.extraStatus"));
  const sheetMaxHeight = () => Math.min(windowSize().height - barTop() - 12, Math.round(windowSize().height * 0.78));

  return (
    <Sheet
      open={props.open}
      closeOnSwipe
      closeOnBackdropPress
      accessibilityLabel={t("settings.fallbackTitle")}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/60"
      popupStyle={{
        maxHeight: sheetMaxHeight(),
        borderCurve: "continuous",
        backgroundColor: dark() ? "#101010" : undefined,
      }}
      popupClass="rounded-t-[28px] bg-popover"
    >
      <View testID="phone-settings" class="shrink">
        <View testID="phone-settings-grabber" class="h-5 items-center justify-center">
          <View
            class="h-[5px] w-9 rounded-full bg-foreground/[0.22]"
            style={{ backgroundColor: dark() ? "#5A5A5E" : undefined }}
          />
        </View>
        <View testID="phone-settings-header" class="min-h-[44px] flex-row items-center justify-between px-4 pb-2">
          <View style={{ width: 68, height: 44 }} />
          <Text
            testID="phone-settings-title"
            class="min-w-0 flex-1 text-center text-[17px] font-semibold text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {t("settings.fallbackTitle")}
          </Text>
          <Button
            testID="phone-settings-done"
            accessibilityLabel={t("settings.done")}
            onPress={props.onClose}
            class="min-h-[44px] min-w-[68px] items-end justify-center"
          >
            <View
              class={dark() ? "h-[34px] min-w-[64px] items-center justify-center rounded-full px-4" : "h-[34px] min-w-[64px] items-center justify-center rounded-full bg-foreground/[0.08] px-4"}
              style={{ backgroundColor: dark() ? "#2C2C2E" : undefined }}
            >
              <Text class="text-[15px] font-semibold text-foreground">{t("settings.done")}</Text>
            </View>
          </Button>
        </View>
        <AppScroll class="shrink" contentClass="px-4 pt-1 pb-4 gap-5" keyboardShouldPersistTaps="handled">
          <Button
            testID="phone-settings-account-card"
            onPress={() => openSettings("general")}
            class={`min-h-[64px] flex-row items-center gap-3 px-3.5 py-3 active:opacity-80 ${cardClass()}`}
            style={{ backgroundColor: cardBg(), borderCurve: "continuous" }}
          >
            <AccountFace name={name()} picture={user()?.avatarUrl} size={42} />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                {name()}
              </Text>
              <If when={accountDetail()}>
                {(detail) => (
                  <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {detail()}
                  </Text>
                )}
              </If>
            </View>
            <Icon name="chevron-right" size={16} tone="muted" />
          </Button>

          <View testID="phone-settings-group-account" class="gap-1.5">
            <Text class="px-3 text-[12px] font-medium tracking-wider uppercase text-muted-foreground">
              {t("settings.group.account")}
            </Text>
            <View class={cardClass()} style={{ backgroundColor: cardBg(), borderCurve: "continuous" }}>
              <Each of={ACCOUNT_NAV_ITEMS} key={(item) => item.id}>
                {(item, index) => (
                  <SheetRow item={item()} last={index() === ACCOUNT_NAV_ITEMS.length - 1} />
                )}
              </Each>
            </View>
          </View>

          <View testID="phone-settings-group-usage" class="gap-1.5">
            <Text class="px-3 text-[12px] font-medium tracking-wider uppercase text-muted-foreground">
              {t("settings.group.usage")}
            </Text>
            <View class={cardClass()} style={{ backgroundColor: cardBg(), borderCurve: "continuous" }}>
              <SheetRow item={USAGE_NAV_ITEM} />
              <Button
                testID="phone-settings-extra-usage"
                onPress={() => openSettings("models")}
                class="min-h-[48px] flex-row items-center gap-3 px-3.5 py-2.5 active:bg-foreground/[0.08]"
              >
                <SettingsIconBadge icon="models" size={28} />
                <Text class="min-w-0 flex-1 text-[15px] text-foreground" style={{ numberOfLines: 1 }}>
                  {t("settings.usage.extraLabel")}
                </Text>
                <Text class="text-[14px] text-muted-foreground tabular-nums">{extraStatus()}</Text>
                <Icon name="chevron-right" size={16} tone="muted" />
              </Button>
            </View>
            <Text testID="phone-settings-usage-note" class="px-3 text-[13px] leading-[18px] text-muted-foreground">
              {t("settings.usage.extraNote")}
            </Text>
          </View>

          <View testID="phone-settings-group-advanced" class="gap-1.5">
            <View class={cardClass()} style={{ backgroundColor: cardBg(), borderCurve: "continuous" }}>
              <SheetRow item={ADVANCED_NAV_ITEM} last trailing={String(ADVANCED_NAV_ITEMS.length)} />
            </View>
          </View>

          <View style={{ height: footRoom() }} />
        </AppScroll>
      </View>
    </Sheet>
  );
}

export function PhoneSettingsSection(props: { section: SettingsSectionId }) {
  loadDataForSection(props.section);
  return (
    <View testID={`phone-settings-${props.section}`} class="flex-1 bg-background">
      <TopBar>
        <Title text={ALL_SETTINGS_NAV_ITEMS.find((item) => item.id === props.section)?.label ?? t("settings.fallbackTitle")} />
        <PageActions section={props.section} />
      </TopBar>
      <TopBarScroll testID="settings-page" surface="background" contentClass="px-4 pb-8 pt-2 gap-4 w-full">
        <SettingsSectionBody
          section={props.section}
          onManageAccounts={() => openSettings("models")}
          onOpen={(id) => openSettings(id)}
        />
      </TopBarScroll>
    </View>
  );
}
