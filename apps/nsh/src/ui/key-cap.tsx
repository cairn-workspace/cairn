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

type KeyTone = "muted" | "primary-fg";

function KeyGlyph(props: { label: string; tone?: KeyTone }) {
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

function KeyCap(props: { label: string; tone?: KeyTone }) {
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class={`h-5 min-w-5 shrink-0 items-center justify-center rounded-[6px] border px-1 ${props.tone === "primary-fg" ? "border-primary-foreground/45" : "border-foreground/30"}`}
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
