import { effect, type JSX, signal, untracked, View, type ViewRef } from "nsh";
import { Button, type RichEditorPastedFiles } from "nsh/base";
import { TalkGlow, TalkMicButton, UnderVoice, VoiceButton, VoiceControls, VoiceStrip } from "../../components/VoiceControls";
import { t } from "../../i18n";
import type { VoiceConversation } from "../../lib/voice-conversation";
import type { VoiceInput } from "../../lib/voice-input";
import { dimmedBehind } from "../../ui/app-focus";
import { ComposerEditor, type ComposerEditorSession } from "../../ui/composer-editor";
import { FloatingSurface } from "../../ui/floating-primitives";
import { SendArrow } from "../../ui/icons";
import { type RoundAction, RoundButton } from "../../ui/round-button";
import { glassOverPage } from "../../ui/surface-tokens";
import { phoneComposerExpanded } from "../../lib/phone-composer-layout";

function buildTalkAction(talk: VoiceConversation, voice: VoiceInput | undefined, draft: string): RoundAction {
  if (talk.phase() !== "listening") {
    return { id: "talk-break-in", label: t("voiceControls.talkBreakIn"), mark: "stop", filled: true, onPress: talk.breakIn };
  }
  const disabled = voice?.phase() === "finishing" || draft.trim().length === 0;
  return { id: "talk-say", label: t("voiceControls.talkSay"), mark: "send", filled: true, disabled, onPress: talk.saidIt };
}

export function PhoneComposer(props: {
  session: ComposerEditorSession;
  placeholder: string;
  onPasteFiles?: (paste: RichEditorPastedFiles) => void;
  surfaceRef?: (ref: ViewRef) => void;
  header?: JSX.Element;
  leading?: JSX.Element;
  collapsedControls?: JSX.Element;
  expandedControls?: JSX.Element;
  trailing?: JSX.Element;
  voice?: VoiceInput;
  talk?: VoiceConversation;
  canTalk?: boolean;
  hideSend?: boolean;
  canSend: boolean;
  busy: boolean;
  running?: boolean;
  attachmentsCount: number;
  hasQuote: boolean;
  hasQuestion: boolean;
  commandActive?: boolean;
  stopLabel?: string;
  onSend: () => void;
  onStop?: () => void;
}) {
  const voiceBar = signal(false);
  const surfaceWidth = signal(360);

  effect(() => {
    if (props.voice?.active() && !props.talk?.active() && !untracked(voiceBar)) {
      queueMicrotask(() => voiceBar.set(true));
    }
  });

  const talking = () => Boolean(props.talk?.active());
  const hasVoiceButton = () => Boolean(props.voice && props.voice.available() && !talking());

  const expanded = () =>
    phoneComposerExpanded({
      draft: props.session.text(),
      composerWidth: surfaceWidth(),
      hasVoiceButton: hasVoiceButton(),
      attachments: props.attachmentsCount,
      hasQuote: props.hasQuote,
      hasQuestion: props.hasQuestion,
      voiceActive: voiceBar() || Boolean(props.voice?.active()),
      talking: talking(),
      manualExpanded: false,
    });

  const handlePrimarySend = () => {
    if (props.voice && untracked(props.voice.active)) props.voice.finish();
    else props.onSend();
  };

  const renderPrimaryButton = () => {
    if (props.hideSend) return null;
    if (talking() && props.talk) {
      return <RoundButton action={buildTalkAction(props.talk, props.voice, props.session.text())} />;
    }
    if (props.running && !props.canSend && props.onStop) {
      return (
        <Button
          testID="composer-stop-btn"
          accessibilityLabel={props.stopLabel ?? t("convPane.stopRun")}
          onPress={props.onStop}
          class="h-8 w-8 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
        >
          <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
        </Button>
      );
    }
    if (props.talk && props.canTalk && !props.canSend && !props.running && !props.voice?.active()) {
      return (
        <RoundButton
          action={{
            id: "composer-talk-btn",
            label: t("voiceControls.talkStart"),
            mark: "talk",
            filled: true,
            onPress: props.talk.start,
          }}
        />
      );
    }
    return (
      <Button
        testID="composer-send-btn"
        accessibilityLabel={t("composer.sendLabel")}
        disabled={props.busy}
        onPress={handlePrimarySend}
        class={`h-8 w-8 rounded-full items-center justify-center shrink-0 ${
          props.canSend ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.11]"
        }`}
      >
        <View class={props.canSend ? "" : "opacity-60"}>
          <SendArrow tone={props.canSend ? "primary-fg" : "muted"} />
        </View>
      </Button>
    );
  };

  const renderExpandedControls = () => (
    <>
      {props.leading}
      <If when={talking() && props.voice && props.talk} else={<View class="flex-1" />}>
        <View class="relative h-8 min-w-0 flex-1">
          <VoiceStrip voice={props.voice!} talk={props.talk!} />
        </View>
      </If>
      <If when={!talking()}>{props.expandedControls}</If>
      <If when={hasVoiceButton()}>
        <VoiceButton voice={props.voice!} testID="composer-mic-btn" />
      </If>
      <If when={talking() && Boolean(props.talk)}>
        <TalkMicButton talk={props.talk!} />
      </If>
      <If when={!talking()}>{props.trailing}</If>
      {renderPrimaryButton()}
    </>
  );

  const containerStyle = () => ({
    ...glassOverPage(),
    borderRadius: expanded() ? 22 : 999,
    ...(props.commandActive ? { borderWidth: 1, borderColor: "rgba(214, 104, 72, 0.5)" } : {}),
  });

  return (
    <View class="w-full" onLayout={(e) => { if (untracked(surfaceWidth) !== e.bounds.size.width) surfaceWidth.set(e.bounds.size.width); }}>
      <FloatingSurface
        preset={expanded() ? "composer" : "pill"}
        testID="composer-bar"
        surfaceRef={props.surfaceRef}
        style={containerStyle()}
        class={
          expanded()
            ? "px-2 pt-2 pb-1.5 gap-1.5"
            : "min-h-[46px] flex-row items-center gap-1 px-1.5 py-[5px]"
        }
      >
        <If when={Boolean(props.talk) && Boolean(props.voice)}>
          <TalkGlow talk={props.talk!} voice={props.voice!} width={surfaceWidth()} />
        </If>
        <If when={expanded()}>{props.header}</If>
        <If when={!expanded() && Boolean(props.leading)}>
          <View class={`shrink-0 ${dimmedBehind()}`}>{props.leading}</View>
        </If>
        <ComposerEditor
          testID="composer-input"
          session={props.session}
          placeholder={props.placeholder}
          onPasteFiles={props.onPasteFiles ?? (() => {})}
          class={`${expanded() ? "mx-1.5 mt-0.5" : "mx-1 min-w-0 flex-1"} ${dimmedBehind()}`}
        />
        <View class={`${expanded() ? "" : "shrink-0"} ${dimmedBehind()}`}>
          <If
            when={expanded()}
            else={
              <View class="h-9 flex-row items-center gap-0.5 shrink-0">
                <If when={!talking()}>{props.collapsedControls}</If>
                <If when={hasVoiceButton()}>
                  <VoiceButton voice={props.voice!} testID="composer-mic-btn" />
                </If>
                {renderPrimaryButton()}
              </View>
            }
          >
            {props.voice && !talking() ? (
              <>
                <UnderVoice voice={props.voice}>{renderExpandedControls()}</UnderVoice>
                <If when={voiceBar()}>
                  <VoiceControls
                    voice={props.voice}
                    onSend={() => props.voice!.finishAndSend(() => props.onSend())}
                    onClosed={() => voiceBar.set(false)}
                  />
                </If>
              </>
            ) : (
              <View class="h-8 flex-row items-center gap-1">{renderExpandedControls()}</View>
            )}
          </If>
        </View>
      </FloatingSurface>
    </View>
  );
}
