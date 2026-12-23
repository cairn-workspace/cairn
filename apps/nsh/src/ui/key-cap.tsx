import { platform, Text, View } from "nsh";
import { Icon } from "./icons";

const isMac = platform.os === "macos";

const KEY_ICONS: Record<string, string | undefined> = {
  "↵": "return",
  "↑": "arrow-up",
  "↓": "arrow-down",
  ...(isMac ? { "⌘": "command", "⇧": "shift", "⌥": "option", "⌃": "chevron-up" } : {}),
};
const KEY_NAMES: Record<string, string | undefined> = isMac ? {} : { "⌘": "Ctrl", "⇧": "Shift", "⌥": "Alt", "⌃": "Ctrl" };

export function KeyGlyph(props: { label: string; tone?: "muted" | "primary-fg" }) {
  return (
    <If
      when={KEY_ICONS[props.label]}
      else={
        <Text class={`text-[11px] ${props.tone === "primary-fg" ? "text-primary-foreground" : "text-muted-foreground"}`}>
          {KEY_NAMES[props.label] ?? props.label}
        </Text>
      }
    >
      {(name) => <Icon name={name()} size={12} tone={props.tone ?? "muted"} />}
    </If>
  );
}

export function KeyCap(props: { label: string }) {
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class="h-5 min-w-5 shrink-0 items-center justify-center rounded-[6px] border border-foreground/20 px-1"
    >
      <KeyGlyph label={props.label} />
    </View>
  );
}
