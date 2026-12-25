import { platform, Text, View } from "nsh";
import { Icon } from "./icons";

const isMac = platform.os === "macos";

const KEY_ICONS: Record<string, string | undefined> = {
  "↵": "return",
  "↑": "arrow-up",
  "↓": "arrow-down",
  ...(isMac ? { "⌘": "command", "⇧": "shift", "⌥": "option", "⌃": "control" } : {}),
};
const KEY_NAMES: Record<string, string | undefined> = isMac ? {} : { "⌘": "Ctrl", "⇧": "Shift", "⌥": "Alt", "⌃": "Ctrl" };

export const shortcutText = (keys: string) => keys.replace(/[⌘⇧⌥⌃]/g, (key) => (KEY_NAMES[key] ? `${KEY_NAMES[key]}+` : key));

type KeyTone = "muted" | "primary-fg";

function KeyGlyph(props: { label: string; tone?: KeyTone }) {
  return (
    <If
      when={KEY_ICONS[props.label]}
      else={
        <Text class={`text-mini ${props.tone === "primary-fg" ? "text-primary-foreground" : "text-muted-foreground"}`}>
          {KEY_NAMES[props.label] ?? props.label}
        </Text>
      }
    >
      {(name) => <Icon name={name()} size={12} tone={props.tone ?? "muted"} />}
    </If>
  );
}

function KeyCap(props: { label: string; tone?: KeyTone }) {
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class={`h-5 min-w-5 shrink-0 items-center justify-center rounded-small px-1 ${props.tone === "primary-fg" ? "bg-primary-foreground/25" : "bg-fill-strong"}`}
    >
      <KeyGlyph label={props.label} tone={props.tone} />
    </View>
  );
}

export function KeyCaps(props: { keys: readonly string[]; tone?: KeyTone }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      <Each of={props.keys} key={(k, i) => `${i}:${k}`}>{(k) => <KeyCap label={k()} tone={props.tone} />}</Each>
    </View>
  );
}
