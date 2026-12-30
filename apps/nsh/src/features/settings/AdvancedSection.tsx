import { Text, View } from "nsh";
import type { SettingsSectionId } from "../../api/types";
import { ADVANCED_NAV_ITEMS } from "../../lib/settings-nav";
import { ClippedText } from "../../ui/clipped-text";
import { Icon } from "../../ui/icons";
import { SettingsGroup, SettingsIconBadge, SettingsPressRow } from "../../ui/primitives";

export function AdvancedSection(props: { onOpen: (id: SettingsSectionId) => void }) {
  return (
    <View testID="advanced-section">
      <SettingsGroup>
        <Each of={[...ADVANCED_NAV_ITEMS]} key={(item) => item.id}>
          {(item, index) => (
            <SettingsPressRow testID={`settings-nav-${item().id}`} last={index() === ADVANCED_NAV_ITEMS.length - 1} onPress={() => props.onOpen(item().id)}>
              <SettingsIconBadge icon={item().icon} size={26} />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-[13px] text-foreground">{item().label}</Text>
                <ClippedText class="text-[12px] text-muted-foreground" text={item().detail} />
              </View>
              <Icon name="chevron-right" size={16} tone="muted" />
            </SettingsPressRow>
          )}
        </Each>
      </SettingsGroup>
    </View>
  );
}
