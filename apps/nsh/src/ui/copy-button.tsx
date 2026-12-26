import { cleanup, Clipboard, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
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
    let text: string;
    try {
      text = await props.text();
    } catch {
      return;
    }
    if ((await Clipboard.writeText(text)) === "failed") return;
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
    <Button
      testID={props.testID}
      accessibilityLabel={copied() ? props.copiedLabel : props.label}
      onPress={() => void copy()}
      class={`h-6 w-6 shrink-0 rounded-md items-center justify-center hover:bg-foreground/[0.055] active:bg-foreground/[0.14] focus-visible:opacity-100 ${
        props.revealOnHover && !copied() ? "opacity-0 group-hover:opacity-100" : "opacity-100"
      } ${props.class ?? ""}`}
    >
      <View testID={copied() && props.testID ? `${props.testID}-done` : undefined}>
        <Icon name={copied() ? "check" : "copy"} size={16} tone={copied() ? "fg" : "muted"} />
      </View>
    </Button>
  );
}

export function MessageActions(props: {
  testID: string;
  text: () => string;
  label: string;
  copiedLabel: string;
  time: string;
  usage?: string;
  class?: string;
}) {
  const time = () => (
    <Text
      testID={`${props.testID}-time`}
      class="font-mono text-[12px] text-muted-foreground opacity-0 group-hover:opacity-100"
      style={{ fontVariant: ["tabular-nums"] }}
    >
      {props.time}
    </Text>
  );
  return (
    <View class={`h-6 flex-row items-center gap-2 ${props.class ?? ""}`}>
      <CopyButton testID={props.testID} text={props.text} label={props.label} copiedLabel={props.copiedLabel} revealOnHover />
      <If when={props.usage} else={time()}>
        {(usage) => (
          <NativeTooltip text={usage()}>
            <View testID={`${props.testID}-usage`} accessibilityLabel={`${props.time}，${usage()}`}>
              {time()}
            </View>
          </NativeTooltip>
        )}
      </If>
    </View>
  );
}
