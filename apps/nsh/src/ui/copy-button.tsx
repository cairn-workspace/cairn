import { cleanup, Clipboard, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { Icon } from "./icons";
import { NativeTooltip } from "./native-tooltip";
import { CONTROL_FILL } from "./primitives";

const COPIED_MS = 1500;

export function CopyButton(props: {
  text: () => string | Promise<string>;
  label: string;
  copiedLabel: string;
  testID?: string;
  revealOnHover?: boolean;
  showLabel?: boolean;
  class?: string;
}) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const copy = async () => {
    const value = await props.text();
    if ((await Clipboard.writeText(value)) === "failed") return;
    copied.set(true);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(false), COPIED_MS);
  };
  if (props.showLabel) {
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={copied() ? props.copiedLabel : props.label}
        onPress={() => void copy()}
        class={`h-[30px] shrink-0 flex-row items-center gap-1.5 rounded-full px-3.5 ${CONTROL_FILL} ${props.class ?? ""}`}
      >
        <View
          testID={copied() && props.testID ? `${props.testID}-done` : undefined}
          class="flex-row items-center gap-1.5"
        >
          <Icon name={copied() ? "check" : "copy"} size={12} tone="fg" />
          <Text class="text-[13px] font-medium text-foreground">
            {copied() ? props.copiedLabel : props.label}
          </Text>
        </View>
      </Button>
    );
  }
  return (
    <NativeTooltip
      text={copied() ? props.copiedLabel : props.label}
      testID={props.testID ? `tooltip-${props.testID}` : undefined}
    >
      <Button
        testID={props.testID}
        accessibilityLabel={copied() ? props.copiedLabel : props.label}
        onPress={() => void copy()}
        style={{ cursor: "pointer" }}
        class={`h-6 w-6 shrink-0 rounded-md items-center justify-center hover:bg-foreground/[0.055] active:bg-foreground/[0.14] focus-visible:opacity-100 ${
          props.revealOnHover && !copied() ? "opacity-0 group-hover:opacity-100" : "opacity-100"
        } ${props.class ?? ""}`}
      >
        <View testID={copied() && props.testID ? `${props.testID}-done` : undefined}>
          <Icon name={copied() ? "check" : "copy"} size={16} tone={copied() ? "fg" : "muted"} />
        </View>
      </Button>
    </NativeTooltip>
  );
}

export function MessageActions(props: {
  testID: string;
  text: () => string;
  label: string;
  copiedLabel: string;
  time: string;
  usage?: string;
  trailing?: JSX.Element;
  class?: string;
}) {
  const timeCopied = signal(false);
  let timeTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timeTimer));
  const copyTime = async () => {
    if (!props.time) return;
    if ((await Clipboard.writeText(props.time)) === "failed") return;
    timeCopied.set(true);
    clearTimeout(timeTimer);
    timeTimer = setTimeout(() => timeCopied.set(false), COPIED_MS);
  };
  const timeTooltip = () => {
    if (timeCopied()) return props.copiedLabel;
    if (props.usage) return `${props.usage} · ${t("ui.copyButton.copyTime")}`;
    return t("ui.copyButton.copyTime");
  };
  const timeControl = () => (
    <Button
      testID={`${props.testID}-time`}
      accessibilityLabel={timeCopied() ? props.copiedLabel : props.time ? `${props.time} · ${t("ui.copyButton.copyTime")}` : ""}
      disabled={!props.time}
      onPress={() => void copyTime()}
      style={props.time ? { cursor: "pointer" } : undefined}
      class={`rounded-md px-1 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14] focus-visible:opacity-100 ${
        timeCopied() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
      }`}
    >
      <Text
        class={`font-mono text-[12px] ${timeCopied() ? "text-foreground" : "text-muted-foreground"}`}
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {props.time}
      </Text>
    </Button>
  );
  return (
    <View class={`h-6 flex-row items-center gap-1.5 ${props.class ?? ""}`} style={{ userSelect: "none" }}>
      <CopyButton testID={props.testID} text={props.text} label={props.label} copiedLabel={props.copiedLabel} revealOnHover />
      <NativeTooltip
        text={timeTooltip()}
        disabled={!props.time && !props.usage}
        testID={`tooltip-${props.testID}-time`}
      >
        <If when={props.usage} else={timeControl()}>
          {(usage) => (
            <View testID={`${props.testID}-usage`} accessibilityLabel={`${props.time}，${usage()}`}>
              {timeControl()}
            </View>
          )}
        </If>
      </NativeTooltip>
      <If when={Boolean(props.trailing)}>{props.trailing}</If>
    </View>
  );
}
