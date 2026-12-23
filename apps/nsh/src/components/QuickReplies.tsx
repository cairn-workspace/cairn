import { cleanup, effect, keymap, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Spinner } from "../ui/loading";
import { KeyCap } from "../ui/key-cap";

export function QuickReplies(props: {
  replies: readonly string[];
  hidden?: boolean;
  shortcutsEnabled?: boolean;
  onSend: (text: string) => void | Promise<void>;
  onPreview?: (text: string | null) => void;
}) {
  const sendingIndex = signal<number | null>(null);
  const run = async (text: string, idx: number) => {
    if (sendingIndex() !== null) return;
    props.onPreview?.(null);
    sendingIndex.set(idx);
    try {
      await props.onSend(text);
    } finally {
      sendingIndex.set(null);
    }
  };
  effect(() => {
    if (props.hidden || !props.shortcutsEnabled || props.replies.length === 0) return;
    const bindings: Record<string, () => void> = {};
    props.replies.slice(0, 9).forEach((reply, idx) => {
      bindings[`alt+${idx + 1}`] = () => void run(reply, idx);
    });
    cleanup(keymap.bind(bindings, { when: "always", overFocused: true }));
  });
  return (
    <If when={!props.hidden && props.replies.length > 0}>
      <View testID="quick-replies" class="flex-row flex-wrap gap-2 pt-2 pb-1">
        <Each of={props.replies} key={(item, idx) => `${idx}:${item}`}>
          {(text, idx) => (
            <Button
              testID={`quick-reply-${idx()}`}
              disabled={sendingIndex() !== null}
              onMouseEnter={() => props.onPreview?.(text())}
              onMouseLeave={() => props.onPreview?.(null)}
              onPress={() => void run(text(), idx())}
              style={{ borderCurve: "continuous" }}
              class="h-8 flex-row items-center gap-2 rounded-full border-[0.5px] border-hairline/60 bg-foreground/[0.055] pl-3.5 pr-1.5 hover:bg-foreground/[0.10] active:bg-foreground/[0.14]"
            >
              <If when={sendingIndex() === idx()}>
                <Spinner size={12} />
              </If>
              <Text class="text-[13px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
                {text()}
              </Text>
              <KeyCap label={`⌥${idx() + 1}`} />
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}
