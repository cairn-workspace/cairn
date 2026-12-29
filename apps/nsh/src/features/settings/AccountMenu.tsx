import { signal, Text, View } from "nsh";
import { t } from "../../i18n";
import { feedbackSheetOpen } from "../shell/FeedbackSheet";
import { openCairnDocs } from "../../lib/docs-links";
import { SHORTCUTS } from "../../lib/shortcuts";
import {
  appZoom,
  bootstrapData,
  isDevelopmentBuild,
  openChangelogWindow,
  openOnboarding,
  openSettings,
  shortcutsOpen,
  traceLocale,
} from "../../store/app-store";
import { AccountFace } from "../../ui/account-face";
import { NativePopover } from "../../ui/anchored-popover";
import { NativePressButton } from "../../ui/floating-primitives";
import { Icon } from "../../ui/icons";
import { KeyCaps } from "../../ui/key-cap";
import { OptionDivider, OptionRow } from "../../ui/option-row";
import { OPTION_ROW } from "../../ui/surface-tokens";

export function AccountMenu() {
  const open = signal(false);
  const userName = () => {
    const u = bootstrapData()?.user;
    return u?.displayName ?? u?.name ?? u?.email ?? "Cairn";
  };

  const run = (fn: () => void) => {
    open.set(false);
    fn();
  };

  return (
    <NativePopover
      testID="account-menu-popover"
      zoom={appZoom()}
      open={open()}
      onOpenChange={(next) => open.set(next)}
      width={228}
      estimatedHeight={218}
      placement="top"
      align="start"
      offset={8}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativePressButton
          testID="open-settings-btn"
          active={open()}
          onHover={warmAnchor}
          onPressDown={toggle}
          accessibilityLabel={t("sidebar.accountMenuLabel")}
          class="shrink min-w-0 h-8 flex-row items-center gap-2 rounded-full pl-1 pr-3"
        >
          {measure}
          <AccountFace name={userName()} picture={bootstrapData()?.user?.avatarUrl} size={24} />
          <Text class="shrink min-w-0 text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {userName()}
          </Text>
        </NativePressButton>
      )}
    >
      <View class="p-1.5 gap-0.5">
        <OptionRow
          testID="account-menu-settings"
          icon={<Icon name="settings" size={OPTION_ROW.iconPx} tone="fg" />}
          label={t("sidebar.settings")}
          trailing={<KeyCaps keys={SHORTCUTS.openSettings.keys} />}
          selected={false}
          onPress={() => run(() => openSettings())}
        />
        <OptionRow
          testID="account-menu-shortcuts"
          icon={<Icon name="keyboard" size={OPTION_ROW.iconPx} tone="fg" />}
          label={t("shortcuts.title")}
          trailing={<KeyCaps keys={SHORTCUTS.shortcutsHelp.keys} />}
          selected={false}
          onPress={() => run(() => shortcutsOpen.set(true))}
        />
        <OptionDivider />
        <OptionRow
          testID="account-menu-docs"
          icon={<Icon name="book-open" size={OPTION_ROW.iconPx} tone="fg" />}
          label={t("sidebar.docs")}
          selected={false}
          onPress={() => run(() => void openCairnDocs(traceLocale()))}
        />
        <OptionRow
          testID="account-menu-feedback"
          icon={<Icon name="bug" size={OPTION_ROW.iconPx} tone="fg" />}
          label={t("feedback.menuItem")}
          selected={false}
          onPress={() => run(() => feedbackSheetOpen.set(true))}
        />
        <If when={isDevelopmentBuild()}>
          <OptionRow
            testID="account-menu-onboarding"
            icon={<Icon name="sparkles" size={OPTION_ROW.iconPx} tone="fg" />}
            label={t("sidebar.onboarding")}
            selected={false}
            onPress={() => run(() => openOnboarding())}
          />
        </If>
        <OptionRow
          testID="account-menu-changelog"
          icon={<Icon name="file-text" size={OPTION_ROW.iconPx} tone="fg" />}
          label={t("sidebar.changelog")}
          selected={false}
          onPress={() => run(() => openChangelogWindow())}
        />
      </View>
    </NativePopover>
  );
}
