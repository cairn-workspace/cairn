import { Scroll, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { KeyCap, MacButton } from "../ui/primitives";
import { SHEET_CLASS, SHEET_FRAME, SheetCard } from "../ui/settings-parts";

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
    title: "导航与搜索",
    items: [
      { label: "全局搜索 / 快速跳转", keys: ["⌘", "K"] },
      { label: "新对话", keys: ["⌘", "N"] },
      { label: "聚焦主输入框", keys: ["⌘", "L"] },
      { label: "后退", keys: ["⌘", "["] },
      { label: "前进", keys: ["⌘", "]"] },
      { label: "打开设置", keys: ["⌘", ","] },
      { label: "快捷键帮助", keys: ["⌘", "/"] },
    ],
  },
  {
    title: "对话与模型",
    items: [
      { label: "切换模型与推理强度", keys: ["⇧", "⌘", "M"] },
      { label: "菜单栏状态面板", keys: ["⇧", "⌘", "S"] },
      { label: "打开引导流程", keys: ["⇧", "⌘", "G"] },
    ],
  },
  {
    title: "面板与标签页",
    items: [
      { label: "切换侧边栏", keys: ["⌘", "\\"] },
      { label: "切换右侧面板", keys: ["⌘", "."] },
      { label: "新建右侧标签页", keys: ["⌘", "T"] },
      { label: "恢复刚关闭的标签页", keys: ["⇧", "⌘", "T"] },
      { label: "搜索打开的标签页", keys: ["⇧", "⌘", "A"] },
      { label: "关闭标签页或窗口", keys: ["⌘", "W"] },
      { label: "切换任务 / 成果 / 电脑 / 记忆", keys: ["⌥", "⇧", "⌘", "T/O/C/M"] },
      { label: "打开终端标签页", keys: ["⌃", "⇧", "`"] },
    ],
  },
  {
    title: "窗口与缩放",
    items: [
      { label: "放大界面", keys: ["⌘", "+"] },
      { label: "缩小界面", keys: ["⌘", "−"] },
      { label: "恢复实际大小", keys: ["⌘", "0"] },
    ],
  },
];

export function ShortcutsSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      testID="shortcuts-sheet"
      open={props.open}
      animation="fade"
      accessibilityLabel="键盘快捷键"
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/20"
      style={{ ...SHEET_FRAME, width: 540 }}
      class={SHEET_CLASS}
    >
      <View class="flex-row items-center justify-between pb-3">
        <Text class="text-[15px] font-medium text-foreground">键盘快捷键</Text>
        <Text class="text-[12px] text-muted-foreground">按 ⌘/ 随时打开</Text>
      </View>
      <Scroll style={{ maxHeight: 440 }} contentClass="gap-4 pr-1">
        <Each of={SHORTCUT_GROUPS} key={(g) => g.title}>
          {(group) => (
            <View class="gap-1.5">
              <Text class="px-1 text-[12px] font-medium text-muted-foreground">{group().title}</Text>
              <SheetCard>
                <Each of={group().items} key={(item) => item.label}>
                  {(item) => (
                    <View class="h-9 flex-row items-center justify-between border-b-[0.5px] border-hairline last:border-b-0">
                      <Text class="text-[13px] text-foreground">{item().label}</Text>
                      <View class="flex-row items-center gap-1">
                        <Each of={item().keys} key={(k, i) => `${item().label}:${i}:${k}`}>
                          {(k) => <KeyCap label={k()} />}
                        </Each>
                      </View>
                    </View>
                  )}
                </Each>
              </SheetCard>
            </View>
          )}
        </Each>
      </Scroll>
      <View class="flex-row justify-end pt-4">
        <MacButton testID="shortcuts-sheet-close" label="完成" variant="primary" onPress={props.onClose} />
      </View>
    </Dialog>
  );
}
