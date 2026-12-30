import { type JSX, untracked, View } from "nsh";
import { dockFoot } from "../../lib/phone";
import type { VoiceInput } from "../../lib/voice-input";
import { LatestButton } from "./ConversationFind";
import { VoiceFallbackNotice } from "./VoiceControls";

export function SubDialogComposerDock(props: {
  farFromLatest: () => boolean;
  composerHeight: { (): number; set: (value: number) => void };
  composerWidth: { set: (value: number) => void };
  onJumpToLatest: () => void;
  voice: VoiceInput;
  withBottomPadding?: boolean;
  children: JSX.Element;
}) {
  let lastWidth = -1;
  return (
    <>
      <LatestButton
        shown={props.farFromLatest()}
        bottom={props.composerHeight() + 8}
        onPress={props.onJumpToLatest}
      />
      <View
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.height);
          if (next > 0 && untracked(props.composerHeight) !== next) props.composerHeight.set(next);
        }}
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          paddingBottom: props.withBottomPadding ? dockFoot() : undefined,
          pointerEvents: "box-none",
        }}
        class={props.withBottomPadding ? "px-3 pt-1" : "px-3 pb-3 pt-1"}
      >
        <View
          class="w-full"
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.width);
            if (next > 0 && next !== lastWidth) {
              lastWidth = next;
              props.composerWidth.set(next);
            }
          }}
        >
          <If when={props.voice.fallback()}>
            {(fb) => (
              <View class="pb-2">
                <VoiceFallbackNotice
                  fallback={fb()}
                  onUseSystem={props.voice.useSystemSpeech}
                  onCancel={props.voice.dismissFallback}
                />
              </View>
            )}
          </If>
          {props.children}
        </View>
      </View>
    </>
  );
}
