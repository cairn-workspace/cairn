import { type Bounds, cleanup, effect, type JSX, keymap, Overlay, View } from "nsh";
import { anchorWithin } from "../../lib/anchor-within";
import { estimatedTextWidth } from "../../lib/composer-layout";
import type { VoiceInput } from "../../lib/voice-input";
import type { ComposerEditorSession } from "../../ui/composer-editor";
import { SharedComposerShell } from "./SharedComposerShell";

const WIDTH = 400;
const SEND_ROOM = 64;
const ACTION_ROOM = 30;
const LEADING_ROOM = 36;

export function InlineComposer(props: {
  testID: string;
  session: ComposerEditorSession;
  at: Bounds;
  area: { left: number; width: number };
  placement: "top" | "bottom";
  placeholder: string;
  busy: boolean;
  running?: boolean;
  autoFocus?: boolean;
  onFocusIn?: () => void;
  onFocusOut?: () => void;
  onInteractStart?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  action?: JSX.Element;
  leading?: JSX.Element;
  voice?: VoiceInput;
  onSend: () => void;
  onQueueSend?: () => void;
  onClose: () => void;
  onPressOutside?: () => void;
}) {
  const placed = () => anchorWithin(props.at, WIDTH, props.area);
  const words = () => props.session.text();
  const taken = () =>
    SEND_ROOM +
    (props.action ? ACTION_ROOM : 0) +
    (props.leading ? LEADING_ROOM : 0) +
    (props.voice?.available() ? ACTION_ROOM : 0);
  const singleRow = () => {
    if (words().includes("\n")) return false;
    const room = placed().width - taken();
    return estimatedTextWidth(props.placeholder) <= room && estimatedTextWidth(words()) <= room;
  };
  effect(() => {
    cleanup(keymap.bind({ escape: () => props.onClose() }, { when: "always", overFocused: true }));
  });
  return (
    <Overlay anchor={placed().anchor} placement={props.placement} offset={8} onCancel={() => props.onClose()} onPressOutside={() => props.onPressOutside?.()}>
      <View
        onMouseEnter={() => props.onPointerEnter?.()}
        onMouseLeave={() => props.onPointerLeave?.()}
        onTouchStartCapture={() => {
          props.onInteractStart?.();
          props.session.editor.focus();
        }}
        onPress={() => {
          props.onInteractStart?.();
          props.session.editor.focus();
        }}
      >
        <SharedComposerShell
          testID={props.testID}
          inputTestID={`${props.testID}-input`}
          sendTestID={`${props.testID}-send`}
          micTestID={`${props.testID}-mic`}
          session={props.session}
          width={placed().width}
          autoFocus={props.autoFocus ?? true}
          solid
          onFocusIn={props.onFocusIn}
          onFocusOut={props.onFocusOut}
          placeholder={props.placeholder}
          singleRow={singleRow()}
          canSend={words().trim().length > 0}
          busy={props.busy}
          running={props.running}
          controls={props.action}
          leading={props.leading}
          voice={props.voice}
          onSend={() => props.onSend()}
          onQueueSend={props.onQueueSend}
        />
      </View>
    </Overlay>
  );
}
