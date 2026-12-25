import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { SettingsSectionId } from "../api/types";
import { accountDetail, PageActions, SettingsSectionBody } from "../components/SettingsWindow";
import { t } from "../i18n";
import { loadDataForSection } from "../store/settings-section-data";
import { ADVANCED_NAV_ITEMS, ALL_SETTINGS_NAV_ITEMS, PRIMARY_NAV_ITEMS } from "../lib/settings-nav";
import { bootstrapData, openSettings } from "../store/app-store";
import { AccountFace } from "../ui/account-face";
import { Icon } from "../ui/icons";
import { SettingsIconBadge } from "../ui/primitives";
import { TopBar, TopBarScroll } from "../ui/top-bar";

function Title(props: { text: string }) {
  return (
    <Text class="min-w-0 flex-1 pl-3 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
      {props.text}
    </Text>
  );
}

export function PhoneSettings() {
  const user = () => bootstrapData()?.user;
  const name = () => user()?.displayName ?? user()?.name ?? "Cairn";
  return (
    <View testID="phone-settings" class="flex-1 bg-background">
      <TopBar>
        <Title text={t("settings.fallbackTitle")} />
      </TopBar>
      <TopBarScroll surface="background" contentClass="px-4 pt-2 pb-6 gap-5">
        <View class="flex-row items-center gap-3 px-1">
          <AccountFace name={name()} picture={user()?.avatarUrl} size={48} />
          <View class="min-w-0 flex-1">
            <Text class="text-[16px] font-semibold text-foreground">{name()}</Text>
            <If when={accountDetail()}>{(detail) => <Text class="text-[12px] text-muted-foreground">{detail()}</Text>}</If>
          </View>
        </View>
        <Each of={[{ title: t("settings.group.general"), items: PRIMARY_NAV_ITEMS }, { title: t("settings.group.advanced"), items: ADVANCED_NAV_ITEMS }]} key={(g) => g.title}>
          {(group) => (
            <View class="gap-1.5">
              <Text class="px-3 text-[12px] text-muted-foreground">{group().title}</Text>
              <View class="overflow-hidden rounded-[18px] bg-foreground/[0.045]">
                <Each of={group().items} key={(s) => s.id}>
                  {(item) => (
                    <Button testID={`settings-nav-${item().id}`} onPress={() => openSettings(item().id)} class="h-[52px] flex-row items-center gap-3 px-3.5 active:bg-foreground/[0.08]">
                      <SettingsIconBadge icon={item().icon} size={28} />
                      <Text class="flex-1 text-[14px] text-foreground">{item().label}</Text>
                      <Icon name="chevron-right" size={16} tone="muted" />
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          )}
        </Each>
      </TopBarScroll>
    </View>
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
        <SettingsSectionBody section={props.section} onManageAccounts={() => openSettings("models")} />
      </TopBarScroll>
    </View>
  );
}
