import { Text, View } from "nsh";
import { KeyCap } from "../ui/key-cap";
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
    title: "导航与搜索",
    items: [
      { label: "全局搜索 / 快速跳转", keys: ["⌘", "K"] },
      { label: "在当前对话中查找", keys: ["⌘", "F"] },
      { label: "下一个匹配", keys: ["⌘", "G"] },
      { label: "上一个匹配", keys: ["⇧", "⌘", "G"] },
      { label: "新对话", keys: ["⌘", "N"] },
      { label: "聚焦主输入框", keys: ["⌘", "L"] },
      { label: "上一个任务", keys: ["⌥", "⌘", "↑"] },
      { label: "下一个任务", keys: ["⌥", "⌘", "↓"] },
      { label: "重命名当前任务", keys: ["⌥", "⌘", "R"] },
      { label: "后退", keys: ["⌘", "["] },
      { label: "前进", keys: ["⌘", "]"] },
      { label: "打开设置", keys: ["⌘", ","] },
      { label: "快捷键帮助", keys: ["⌘", "/"] },
    ],
  },
  {
    title: "对话与模型",
    items: [
      { label: "发送；对方正在回复时直接打断", keys: ["↵"] },
      { label: "排队，等这一轮回复结束再发", keys: ["⌘", "↵"] },
      { label: "换行", keys: ["⇧", "↵"] },
      { label: "输入框为空时，发送第一条建议回复", keys: ["⌘", "↵"] },
      { label: "复制最新回复", keys: ["⇧", "⌘", "C"] },
      { label: "输入框为空时，找回上一条消息", keys: ["↑"] },
      { label: "添加文件", keys: ["⇧", "⌘", "K"] },
      { label: "语音输入", keys: ["⇧", "⌘", "D"] },
      { label: "切换模型与推理强度", keys: ["⇧", "⌘", "M"] },
      { label: "菜单栏状态面板", keys: ["⇧", "⌘", "S"] },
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
      { label: "任务", keys: ["⌥", "⇧", "⌘", "T"] },
      { label: "成果", keys: ["⌥", "⇧", "⌘", "O"] },
      { label: "电脑", keys: ["⌥", "⇧", "⌘", "C"] },
      { label: "记忆", keys: ["⌥", "⇧", "⌘", "M"] },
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
    <FormSheet
      testID="shortcuts-sheet"
      open={props.open}
      width={540}
      closeOnBackdropPress
      title="键盘快捷键"
      headerAccessory={<Text class="text-[12px] text-muted-foreground">按 ⌘/ 随时打开</Text>}
      onClose={props.onClose}
      listHeight={500}
      actions={<SheetButton testID="shortcuts-sheet-close" label="完成" primary onPress={props.onClose} />}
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
    </FormSheet>
  );
}
