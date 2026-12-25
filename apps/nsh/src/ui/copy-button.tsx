import { cleanup, Clipboard, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Icon } from "./icons";
import { NativeTooltip } from "./native-tooltip";

const COPIED_MS = 1500;

export function CopyButton(props: {
  text: () => string;
  label: string;
  copiedLabel: string;
  testID?: string;
  revealOnHover?: boolean;
  alwaysVisible?: boolean;
  class?: string;
}) {
  const copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const copy = async () => {
    if ((await Clipboard.writeText(props.text())) === "failed") return;
    copied.set(true);
    clearTimeout(timer);
    timer = setTimeout(() => copied.set(false), COPIED_MS);
  };
  const visibility = () => {
    if (copied()) return "opacity-100";
    if (props.alwaysVisible) return "opacity-60 group-hover:opacity-100";
    return props.revealOnHover ? "opacity-0 group-hover:opacity-100" : "opacity-100";
  };
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={copied() ? props.copiedLabel : props.label}
      onPress={() => void copy()}
      class={`h-6 w-6 shrink-0 rounded-md items-center justify-center hover:bg-fill active:bg-fill-press focus-visible:opacity-100 ${visibility()} ${props.class ?? ""}`}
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
  alwaysVisible?: boolean;
  class?: string;
}) {
  const time = () => (
    <Text
      testID={`${props.testID}-time`}
      class={`font-mono text-note text-muted-foreground ${props.alwaysVisible ? "opacity-60 group-hover:opacity-100" : "opacity-0 group-hover:opacity-100"}`}
      style={{ fontVariant: ["tabular-nums"] }}
    >
      {props.time}
    </Text>
  );
  return (
    <View class={`h-6 flex-row items-center gap-2 ${props.class ?? ""}`}>
      <CopyButton
        testID={props.testID}
        text={props.text}
        label={props.label}
        copiedLabel={props.copiedLabel}
        revealOnHover
        alwaysVisible={props.alwaysVisible}
      />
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
