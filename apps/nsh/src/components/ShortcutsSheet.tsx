import { Text, View } from "nsh";
import { t } from "../i18n";
import { KeyCaps, shortcutText } from "../ui/key-cap";
import { FormSheet, SheetButton, SheetCard } from "../ui/settings-parts";

interface ShortcutItem {
  label: string;
  keys: readonly string[];
}

interface ShortcutGroup {
  title: string;
  items: readonly ShortcutItem[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    get title() { return t("shortcuts.group.nav"); },
    items: [
      { get label() { return t("shortcuts.nav.search"); }, keys: ["⌘", "K"] },
      { get label() { return t("shortcuts.nav.find"); }, keys: ["⌘", "F"] },
      { get label() { return t("shortcuts.nav.nextMatch"); }, keys: ["⌘", "G"] },
      { get label() { return t("shortcuts.nav.prevMatch"); }, keys: ["⇧", "⌘", "G"] },
      { get label() { return t("shortcuts.nav.newChat"); }, keys: ["⌘", "N"] },
      { get label() { return t("shortcuts.nav.focusComposer"); }, keys: ["⌘", "L"] },
      { get label() { return t("shortcuts.nav.prevTask"); }, keys: ["⌥", "⌘", "↑"] },
      { get label() { return t("shortcuts.nav.nextTask"); }, keys: ["⌥", "⌘", "↓"] },
      { get label() { return t("shortcuts.nav.renameTask"); }, keys: ["⌥", "⌘", "R"] },
      { get label() { return t("shortcuts.nav.back"); }, keys: ["⌘", "["] },
      { get label() { return t("shortcuts.nav.forward"); }, keys: ["⌘", "]"] },
      { get label() { return t("shortcuts.nav.settings"); }, keys: ["⌘", ","] },
      { get label() { return t("shortcuts.nav.help"); }, keys: ["⌘", "/"] },
    ],
  },
  {
    get title() { return t("shortcuts.group.chat"); },
    items: [
      { get label() { return t("shortcuts.chat.send"); }, keys: ["↵"] },
      { get label() { return t("shortcuts.chat.queue"); }, keys: ["⌘", "↵"] },
      { get label() { return t("shortcuts.chat.copyReply"); }, keys: ["⇧", "⌘", "C"] },
      { get label() { return t("shortcuts.chat.attach"); }, keys: ["⇧", "⌘", "K"] },
      { get label() { return t("shortcuts.chat.voice"); }, keys: ["⇧", "⌘", "D"] },
      { get label() { return t("shortcuts.chat.model"); }, keys: ["⇧", "⌘", "M"] },
      { get label() { return t("shortcuts.chat.tray"); }, keys: ["⇧", "⌘", "S"] },
    ],
  },
  {
    get title() { return t("shortcuts.group.panels"); },
    items: [
      { get label() { return t("shortcuts.panels.sidebar"); }, keys: ["⌘", "\\"] },
      { get label() { return t("shortcuts.panels.right"); }, keys: ["⌘", "."] },
      { get label() { return t("shortcuts.panels.newTab"); }, keys: ["⌘", "T"] },
      { get label() { return t("shortcuts.panels.reopenTab"); }, keys: ["⇧", "⌘", "T"] },
      { get label() { return t("shortcuts.panels.searchTabs"); }, keys: ["⇧", "⌘", "A"] },
      { get label() { return t("shortcuts.panels.close"); }, keys: ["⌘", "W"] },
      { get label() { return t("shortcuts.panels.tasks"); }, keys: ["⌥", "⇧", "⌘", "T"] },
      { get label() { return t("shortcuts.panels.outputs"); }, keys: ["⌥", "⇧", "⌘", "O"] },
      { get label() { return t("shortcuts.panels.computers"); }, keys: ["⌥", "⇧", "⌘", "C"] },
      { get label() { return t("shortcuts.panels.memory"); }, keys: ["⌥", "⇧", "⌘", "M"] },
      { get label() { return t("shortcuts.panels.terminal"); }, keys: ["⌃", "⇧", "`"] },
    ],
  },
  {
    get title() { return t("shortcuts.group.window"); },
    items: [
      { get label() { return t("shortcuts.window.zoomIn"); }, keys: ["⌘", "+"] },
      { get label() { return t("shortcuts.window.zoomOut"); }, keys: ["⌘", "−"] },
      { get label() { return t("shortcuts.window.zoomReset"); }, keys: ["⌘", "0"] },
    ],
  },
];

export function ShortcutsSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <FormSheet
      testID="shortcuts-sheet"
      open={props.open}
      width={540}
      closeOnBackdropPress
      title={t("shortcuts.title")}
      headerAccessory={<Text class="text-[12px] text-muted-foreground">{t("shortcuts.hintPrefix")}{shortcutText("⌘/")}{t("shortcuts.hintSuffix")}</Text>}
      onClose={props.onClose}
      listHeight={500}
      actions={<SheetButton testID="shortcuts-sheet-close" label={t("shortcuts.done")} primary onPress={props.onClose} />}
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
