import { cleanup, keymap, Text, View } from "nsh";
import { Button } from "nsh/base";
import { withLatinSpaces } from "../lib/task-standing";
import { KeyCap } from "./key-cap";
import { CONTROL_FILL } from "./primitives";

function FirstReplyKey(props: { onPick: () => void }) {
  cleanup(keymap.bind({ "mod+enter": props.onPick }, { when: "always", overFocused: true }));
  return null;
}

export function ReplyChips(props: {
  testID: string;
  itemID: string;
  label: string;
  replies: readonly string[];
  disabled: boolean;
  keyed: boolean;
  onPick: (index: number) => void;
}) {
  return (
    <View testID={props.testID} role="group" accessibilityLabel={props.label} class="flex-row flex-wrap items-center gap-1.5">
      <If when={props.keyed && !props.disabled}>
        <FirstReplyKey onPick={() => props.onPick(0)} />
      </If>
      <Each of={props.replies} key={(reply, index) => `${index}:${reply}`}>
        {(reply, index) => (
          <Button
            testID={`${props.itemID}-${index() + 1}`}
            accessibilityLabel={reply()}
            disabled={props.disabled}
            onPress={() => props.onPick(index())}
            style={{ borderCurve: "continuous" }}
            class={`min-h-7 max-w-full flex-row items-center gap-1.5 rounded-[8px] px-2 py-1 ${CONTROL_FILL}`}
          >
            <Text class="shrink text-[13px] text-foreground">{withLatinSpaces(reply())}</Text>
            <If when={index() === 0}>
              <View class="-mr-0.5 flex-row gap-0.5">
                <KeyCap label="⌘" />
                <KeyCap label="↵" />
              </View>
            </If>
          </Button>
        )}
      </Each>
    </View>
  );
}
