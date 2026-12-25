import { signal, Text } from "nsh";
import { NativeTooltip } from "./native-tooltip";

export function isClipped(text: string, lines: readonly { text: string }[]): boolean {
  return lines.length > 0 && !lines.map((line) => line.text).join("").includes(text);
}

export function ClippedText(props: { text: string; class?: string; boxClass?: string; testID?: string; middle?: boolean }) {
  const clipped = signal(false);
  return (
    <NativeTooltip testID="clipped-text-tip" text={props.text} disabled={!clipped()} class={`min-w-0 ${props.boxClass ?? "shrink"}`}>
      <Text
        testID={props.testID}
        class={props.class}
        style={{ numberOfLines: 1, ...(props.middle ? { textOverflow: "ellipsis-middle" } : {}) }}
        onTextLayout={(e) => clipped.set(isClipped(props.text, e.lines))}
      >
        {props.text}
      </Text>
    </NativeTooltip>
  );
}
