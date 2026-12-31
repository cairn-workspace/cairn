import { effect, type JSX, signal, untracked, View, type ViewRef } from "nsh";
import { Button, type RichEditorPastedFiles } from "nsh/base";
import { t } from "../../i18n";
import type { VoiceConversation } from "../../lib/voice-conversation";
import type { VoiceInput } from "../../lib/voice-input";
import { dimmedBehind } from "../../ui/app-focus";
import { ComposerEditor, type ComposerEditorSession } from "../../ui/composer-editor";
import { FloatingSurface } from "../../ui/floating-primitives";
import { isQueueChordHeld } from "../../lib/modifier-keys";
import { Icon, SendArrow } from "../../ui/icons";
import { type RoundAction, RoundButton } from "../../ui/round-button";
import { glassOverPage } from "../../ui/surface-tokens";
import { TalkGlow, TalkMicButton, UnderVoice, VoiceButton, VoiceControls, VoiceStrip } from "./VoiceControls";

function SendButton(props: { testID: string; enabled: boolean; busy: boolean; queueMode?: boolean; onPress: () => void }) {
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
        <If when={Boolean(props.queueMode)}>
          <View testID="send-glyph-return">
            <Icon name="return" size={15} tone={props.enabled ? "primary-fg" : "muted"} />
          </View>
        </If>
        <If when={!props.queueMode}>
          <View testID="send-glyph-arrow">
            <SendArrow tone={props.enabled ? "primary-fg" : "muted"} />
          </View>
        </If>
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
  talkTestID?: string;
  session: ComposerEditorSession;
  placeholder: string;
  onPasteFiles?: (paste: RichEditorPastedFiles) => void;
  surfaceRef?: (ref: ViewRef) => void;
  header?: JSX.Element;
  leading?: JSX.Element;
  controls?: JSX.Element;
  trailing?: JSX.Element;
  voice?: VoiceInput;
  talk?: VoiceConversation;
  canTalk?: boolean;
  showVoiceButton?: boolean;
  hideSend?: boolean;
  canSend: boolean;
  busy: boolean;
  running?: boolean;
  singleRow?: boolean;
  stopLabel?: string;
  onSend: () => void;
  onQueueSend?: () => void;
  onStop?: () => void;
  editorClass?: string;
  controlsClass?: string;
  minHeight?: number;
  width?: number;
  overPage?: boolean;
  autoFocus?: boolean;
  onFocusIn?: () => void;
  onFocusOut?: () => void;
}) {
  const voiceBar = signal(false);
  const surfaceWidth = signal(props.width ?? 0);
  effect(() => {
    if (props.voice?.active() && !props.talk?.active()) voiceBar.set(true);
  });
  const talking = () => Boolean(props.talk?.active());
  const isSingle = () => Boolean(props.singleRow) && !voiceBar() && !props.voice?.active() && !talking();
  const isCompactInlineMultiline = () =>
    !isSingle() && !props.leading && !props.controls && !props.header && !props.trailing && !voiceBar() && !props.voice?.active() && !talking();

  const talkPrimaryAction = (): RoundAction => {
    const talk = props.talk!;
    if (talk.phase() !== "listening") {
      return {
        id: "talk-break-in",
        label: t("voiceControls.talkBreakIn"),
        mark: "stop",
        filled: true,
        onPress: talk.breakIn,
      };
    }
    const finishing = props.voice?.phase() === "finishing";
    return {
      id: "talk-say",
      label: t("voiceControls.talkSay"),
      mark: "send",
      filled: true,
      disabled: finishing || !props.session.text().trim(),
      onPress: talk.saidIt,
    };
  };

  const primaryControl = () => {
    if (props.hideSend) return null;
    if (talking() && props.talk) {
      return <RoundButton action={talkPrimaryAction()} />;
    }
    if (Boolean(props.running) && !props.canSend && Boolean(props.onStop)) {
      return (
        <Button
          testID={props.stopTestID}
          accessibilityLabel={props.stopLabel ?? t("convPane.stopRun")}
          onPress={() => props.onStop?.()}
          class="h-7 w-7 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
        >
          <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
        </Button>
      );
    }
    if (props.talk && props.canTalk && !props.canSend && !props.running && !props.voice?.active()) {
      return (
        <RoundButton
          action={{
            id: props.talkTestID ?? "composer-talk-btn",
            label: t("voiceControls.talkStart"),
            mark: "talk",
            filled: true,
            onPress: props.talk.start,
          }}
        />
      );
    }
    const queueMode = Boolean(props.running) && props.canSend && isQueueChordHeld();
    return (
      <SendButton
        testID={props.sendTestID}
        enabled={props.canSend}
        busy={props.busy}
        queueMode={queueMode}
        onPress={() => {
          if (props.voice && untracked(props.voice.active)) props.voice.finish();
          else if (queueMode && props.onQueueSend) props.onQueueSend();
          else props.onSend();
        }}
      />
    );
  };

  const row = () => (
    <>
      <If when={!isSingle() && !isCompactInlineMultiline()}>
        {props.leading}
        <If when={talking() && props.voice && props.talk} else={<View class="flex-1" />}>
          <View class="relative h-7 min-w-0 flex-1">
            <VoiceStrip voice={props.voice!} talk={props.talk!} />
          </View>
        </If>
      </If>
      <If when={!talking()}>{props.controls}</If>
      <If when={Boolean(props.voice) && (props.showVoiceButton ?? true) && Boolean(props.voice?.available()) && !talking()}>
        <VoiceButton voice={props.voice!} testID={props.micTestID} />
      </If>
      <If when={talking() && Boolean(props.talk)}>
        <TalkMicButton talk={props.talk!} />
      </If>
      <If when={!talking()}>{props.trailing}</If>
      {primaryControl()}
    </>
  );

  return (
    <View class={props.width ? undefined : "w-full"} onLayout={(e) => surfaceWidth.set(e.bounds.size.width)}>
      <FloatingSurface
        preset="composer"
        testID={props.testID}
        width={props.width}
        surfaceRef={props.surfaceRef}
        style={{ ...(isSingle() ? { borderRadius: 999 } : {}), ...(props.overPage ? glassOverPage() : {}) }}
        class={
          isSingle()
            ? props.leading
              ? "h-[38px] flex-row items-center gap-1 px-[5px]"
              : "h-[38px] flex-row items-center gap-1 pl-3.5 pr-[5px]"
            : isCompactInlineMultiline()
              ? "flex-row items-end gap-1 pl-3 pr-[5px] py-1.5"
              : "pl-1.5 pr-1 pt-1.5 pb-1 gap-1"
        }
      >
        <If when={Boolean(props.talk) && Boolean(props.voice)}>
          <TalkGlow talk={props.talk!} voice={props.voice!} width={surfaceWidth()} />
        </If>
        <If when={!isSingle()}>{props.header}</If>
        <If when={isSingle() && Boolean(props.leading)}>
          <View class={`shrink-0 ${dimmedBehind()}`}>{props.leading}</View>
        </If>
        <View
          class={`${isSingle() ? "mx-1 min-w-0 flex-1" : isCompactInlineMultiline() ? "mx-0.5 my-[3px] min-w-0 flex-1" : "mx-2 mt-1"} ${dimmedBehind()}`}
          style={{ cursor: "text" }}
          onPress={() => props.session.editor.focus()}
        >
          <ComposerEditor
            testID={props.inputTestID}
            session={props.session}
            autoFocus={props.autoFocus}
            onFocusIn={props.onFocusIn}
            onFocusOut={props.onFocusOut}
            placeholder={props.placeholder}
            minHeight={props.minHeight}
            onPasteFiles={props.onPasteFiles ?? (() => {})}
            class={props.editorClass ?? ""}
          />
        </View>
        <View class={`${isSingle() || isCompactInlineMultiline() ? "shrink-0" : ""} ${dimmedBehind()} ${props.controlsClass ?? ""}`}>
          {props.voice && !talking() ? (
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
            <View class="h-7 flex-row items-center gap-1">{row()}</View>
          )}
        </View>
      </FloatingSurface>
    </View>
  );
}
