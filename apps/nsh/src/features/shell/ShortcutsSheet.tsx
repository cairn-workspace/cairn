import { Text, View } from "nsh";
import { t } from "../../i18n";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../../lib/shortcuts";
import { KeyCaps, shortcutText } from "../../ui/key-cap";
import { FormSheet, SheetButton, SheetCard } from "../../ui/settings-parts";

export { SHORTCUT_GROUPS };

export function ShortcutsSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <FormSheet
      testID="shortcuts-sheet"
      open={props.open}
      width={540}
      closeOnBackdropPress
      title={t("shortcuts.title")}
      headerAccessory={
        <Text class="text-[12px] text-muted-foreground">
          {t("shortcuts.hintPrefix")}
          {shortcutText(SHORTCUTS.shortcutsHelp.keys.join(""))}
          {t("shortcuts.hintSuffix")}
        </Text>
      }
      onClose={props.onClose}
      onConfirm={props.onClose}
      enterMode="ack"
      listHeight={440}
      actions={<SheetButton testID="shortcuts-sheet-close" label={t("shortcuts.done")} primary keys={["↵"]} onPress={props.onClose} />}
    >
      <Each of={SHORTCUT_GROUPS} key={(g) => g.title}>
        {(group) => (
          <View class="gap-1.5">
            <Text class="px-1 text-[12px] font-medium text-muted-foreground">{group().title}</Text>
            <SheetCard>
              <Each of={group().items} key={(item) => item.label}>
                {(item) => (
                  <View class="h-9 flex-row items-center justify-between border-b-[0.5px] border-hairline last:border-b-0">
                    <Text class="text-[13px] text-foreground">{item().label}</Text>
                    <KeyCaps keys={item().keys} />
                  </View>
                )}
              </Each>
            </SheetCard>
          </View>
        )}
      </Each>
    </FormSheet>
  );
}
