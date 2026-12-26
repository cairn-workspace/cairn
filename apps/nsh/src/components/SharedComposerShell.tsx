import { effect, type JSX, signal, untracked, View, type ViewRef } from "nsh";
import { Button, type RichEditorPastedFiles } from "nsh/base";
import { t } from "../i18n";
import type { VoiceInput } from "../lib/voice-input";
import { dimmedBehind } from "../ui/app-focus";
import { ComposerEditor, type ComposerEditorSession } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { SendArrow } from "../ui/icons";
import { glassOverPage } from "../ui/surface-tokens";
import { TtsToggleButton, UnderVoice, VoiceButton, VoiceControls } from "./VoiceControls";

function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={t("composer.sendLabel")}
      disabled={props.busy}
      onPress={props.onPress}
      class={`h-7 w-7 rounded-full items-center justify-center shrink-0 ${
        props.enabled ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.11]"
      }`}
    >
      <View class={props.enabled ? "" : "opacity-60"}>
        <SendArrow tone={props.enabled ? "primary-fg" : "muted"} />
      </View>
    </Button>
  );
}

export function SharedComposerShell(props: {
  testID: string;
  inputTestID: string;
  sendTestID: string;
  stopTestID?: string;
  micTestID?: string;
  session: ComposerEditorSession;
  placeholder: string;
  onPasteFiles?: (paste: RichEditorPastedFiles) => void;
  surfaceRef?: (ref: ViewRef) => void;
  header?: JSX.Element;
  leading?: JSX.Element;
  controls?: JSX.Element;
  trailing?: JSX.Element;
  voice?: VoiceInput;
  tts?: {
    enabled: () => boolean;
    speaking: () => boolean;
    onToggle: () => void;
    onStop: () => void;
  };
  showVoiceButton?: boolean;
  hideSend?: boolean;
  canSend: boolean;
  busy: boolean;
  running?: boolean;
  singleRow?: boolean;
  stopLabel?: string;
  onSend: () => void;
  onStop?: () => void;
  editorClass?: string;
  controlsClass?: string;
  minHeight?: number;
  width?: number;
  overPage?: boolean;
  autoFocus?: boolean;
}) {
  const voiceBar = signal(false);
  effect(() => {
    if (props.voice?.active()) voiceBar.set(true);
  });
  const isSingle = () => Boolean(props.singleRow) && !voiceBar() && !props.voice?.active();
  const isCompactInlineMultiline = () =>
    !isSingle() && !props.leading && !props.controls && !props.header && !props.trailing && !voiceBar() && !props.voice?.active();

  const row = () => (
    <>
      <If when={!isSingle() && !isCompactInlineMultiline()}>
        {props.leading}
        <View class="flex-1" />
      </If>
      {props.controls}
      <If when={Boolean(props.voice) && (props.showVoiceButton ?? true) && Boolean(props.voice?.available())}>
        <VoiceButton voice={props.voice!} testID={props.micTestID} />
      </If>
      <If when={Boolean(props.tts)}>
        <TtsToggleButton
          enabled={props.tts!.enabled}
          speaking={props.tts!.speaking}
          onToggle={props.tts!.onToggle}
          onStop={props.tts!.onStop}
        />
      </If>
      {props.trailing}
      <If when={!props.hideSend}>
        <If when={Boolean(props.running) && !props.canSend && Boolean(props.onStop)}>
          <Button
            testID={props.stopTestID}
            accessibilityLabel={props.stopLabel ?? t("convPane.stopRun")}
            onPress={() => props.onStop?.()}
            class="h-7 w-7 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
          >
            <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
          </Button>
        </If>
        <If when={!props.running || props.canSend || !props.onStop}>
          <SendButton
            testID={props.sendTestID}
            enabled={props.canSend}
            busy={props.busy}
            onPress={() => {
              if (props.voice && untracked(props.voice.active)) props.voice.finish();
              else props.onSend();
            }}
          />
        </If>
      </If>
    </>
  );

  return (
    <FloatingSurface
      preset="composer"
      testID={props.testID}
      surfaceRef={props.surfaceRef}
      width={props.width}
      style={{ ...(isSingle() ? { borderRadius: 999 } : {}), ...(props.overPage ? glassOverPage() : {}) }}
      class={
        isSingle()
          ? "h-[38px] flex-row items-center gap-1 px-[5px]"
          : isCompactInlineMultiline()
            ? "flex-row items-end gap-1 pl-2 pr-1.5 py-1.5"
            : "pl-1.5 pr-1 pt-1.5 pb-1 gap-1"
      }
    >
      <If when={!isSingle()}>{props.header}</If>
      <If when={isSingle() && Boolean(props.leading)}>
        <View class={`shrink-0 ${dimmedBehind()}`}>{props.leading}</View>
      </If>
      <ComposerEditor
        testID={props.inputTestID}
        session={props.session}
        autoFocus={props.autoFocus}
        placeholder={props.placeholder}
        minHeight={props.minHeight}
        onPasteFiles={props.onPasteFiles ?? (() => {})}
        class={`${isSingle() ? "mx-1 min-w-0 flex-1" : isCompactInlineMultiline() ? "mx-1 my-[3px] min-w-0 flex-1" : "mx-2 mt-1"} ${dimmedBehind()} ${props.editorClass ?? ""}`}
      />
      <View class={`${isSingle() || isCompactInlineMultiline() ? "shrink-0" : ""} ${dimmedBehind()} ${props.controlsClass ?? ""}`}>
        {props.voice ? (
          <>
            <UnderVoice voice={props.voice}>{row()}</UnderVoice>
            <If when={voiceBar()}>
              <VoiceControls
                voice={props.voice}
                onSend={() => props.voice!.finishAndSend(() => props.onSend())}
                onClosed={() => voiceBar.set(false)}
              />
            </If>
          </>
        ) : (
          <View class="h-7 flex-row items-center gap-0.5">{row()}</View>
        )}
      </View>
    </FloatingSurface>
  );
}
