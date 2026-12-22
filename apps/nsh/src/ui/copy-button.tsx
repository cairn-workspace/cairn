import { cleanup, Clipboard, signal, View } from "nsh";
import { Button } from "nsh/base";
import { Icon } from "./icons";

const COPIED_MS = 1500;

export function CopyButton(props: {
  text: () => string;
  label: string;
  copiedLabel: string;
  testID?: string;
  revealOnHover?: boolean;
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
