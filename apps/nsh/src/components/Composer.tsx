import { type Bounds, cleanup, Clipboard, effect, type JSX, keymap, Overlay, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, Input } from "nsh/base";
import { anchorWithin } from "../lib/anchor-within";
import { attachmentsOf, uploadPastedFiles } from "../store/app-store";
import { dimmedBehind } from "../ui/app-focus";
import { ComposerEditor } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { ComposerMark, Icon } from "../ui/icons";
import { Reveal } from "../ui/reveal";
import { FILL } from "../ui/surface-tokens";
import type { ComposerDesk, Quote } from "./ComposerDesk";
import { ComposerPlusMenu } from "./ConversationMenus";
import { PendingAttachments } from "./MessageAttachments";
import { QuestionActions, QuestionPanel } from "./QuestionPanel";
import { TalkButton, TalkControls, UnderVoice, VoiceButton, VoiceControls, VoiceFallbackNotice } from "./VoiceControls";

const EDGE = { left: 6, right: 4 };
const PLUS_PX = 34;
const TEXT_GAP = { left: 4, right: 10 };
const BOX = { top: 6, bottom: 4, textTop: 4, textInset: 8, rowTop: 4 };
const PILL = { top: 4, bottom: 4, textTop: 3, rowTop: -25 };

function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="发送消息"
      disabled={props.busy}
      onPress={props.onPress}
      class={`h-7 w-7 rounded-full items-center justify-center shrink-0 ${
        props.enabled ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.11]"
      }`}
    >
      <View class={props.enabled ? "" : "opacity-60"}>
        <ComposerMark name="send" tone={props.enabled ? "primary-fg" : "muted"} />
      </View>
    </Button>
  );
}

function StopButton(props: { testID: string; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="停止运行"
      onPress={props.onPress}
      class="h-7 w-7 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
    >
      <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
    </Button>
  );
}

function QuoteChip(props: { desk: ComposerDesk }) {
  return (
    <If when={props.desk.quote()}>
      {(quote) => (
        <View
          testID={`${props.desk.prefix}composer-quote`}
          style={{ borderCurve: "continuous" }}
          class="mb-1 self-start max-w-full flex-row items-center gap-1.5 rounded-[12px] bg-foreground/[0.06] py-1 pl-2.5 pr-1"
        >
          <Icon name="quote" size={16} tone="muted" />
          <Text class="min-w-0 shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {quote().text}
          </Text>
          <Button
            testID={`${props.desk.prefix}composer-quote-clear`}
            accessibilityLabel="取消引用"
            onPress={() => props.desk.quote.set(null)}
            class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        </View>
      )}
    </If>
  );
}

export function Composer(props: { desk: ComposerDesk; placeholder: string; children?: JSX.Element }) {
  const desk = props.desk;
  const id = (name: string) => `${desk.prefix}composer-${name}`;
  const barWidth = signal(0);
  const trailingWidth = signal(0);
  const voiceBar = signal<"dictation" | "talk" | null>(null);
  let bar: ViewRef | undefined;
  effect(() => {
    if (desk.talk.active()) voiceBar.set("talk");
    else if (desk.voice.active()) voiceBar.set("dictation");
  });
  effect(() => {
    if (barWidth() === 0 || trailingWidth() === 0) return;
    desk.slot.set(Math.floor(barWidth() - EDGE.left - EDGE.right - PLUS_PX - TEXT_GAP.left - TEXT_GAP.right - trailingWidth()));
  });
  const pill = () => desk.shape() === "pill";
  const canTalk = () => !desk.question() && !desk.running() && !desk.canSend() && desk.voice.available();
  const look = () => (pill() ? PILL : BOX);
  const placeholder = () => {
    if (desk.voice.active()) return "请说话…";
    if (desk.talk.active()) return "";
    const session = desk.question();
    if (!session) return props.placeholder;
    return session.card.questions[session.step()]!.options.length > 0 ? "输入你的回答，或选上面一项…" : "输入你的回答…";
  };

  return (
    <View class="w-full" onLayout={(e) => barWidth.set(e.bounds.size.width)}>
      <If when={desk.voice.fallback()}>
        {(fallback) => (
          <View class="pb-2">
            <VoiceFallbackNotice fallback={fallback()} onUseSystem={desk.voice.useSystemSpeech} onCancel={desk.voice.dismissFallback} />
          </View>
        )}
      </If>
      <If when={desk.card()}>
        {(session) => (
          <Reveal open={desk.question() !== null} onClosed={() => desk.card.set(null)}>
            <View class="pb-2">
              <QuestionPanel session={session()} typing={desk.text().trim().length > 0} live={desk.question() !== null} />
            </View>
          </Reveal>
        )}
      </If>
      <FloatingSurface
        preset="composer"
        testID={id("bar")}
        surfaceRef={(ref) => {
          bar = ref;
        }}
        style={{ paddingLeft: EDGE.left, paddingRight: EDGE.right, paddingTop: look().top, paddingBottom: look().bottom }}
      >
        <QuoteChip desk={desk} />
        <If when={attachmentsOf(desk.files).length > 0}>
          <View class="mb-1">
            <PendingAttachments files={attachmentsOf(desk.files)} />
          </View>
        </If>
        <ComposerEditor
          testID={id("input")}
          session={desk.editor}
          placeholder={placeholder()}
          onPasteFiles={(paste) => void uploadPastedFiles(desk.files, paste)}
          onHeight={desk.contentGrew}
          onFocused={desk.focused}
          class={dimmedBehind()}
          style={{
            marginTop: look().textTop,
            marginLeft: pill() ? PLUS_PX + TEXT_GAP.left : BOX.textInset,
            marginRight: pill() ? trailingWidth() + TEXT_GAP.right : BOX.textInset,
          }}
        />
        <View class={dimmedBehind()} style={{ marginTop: look().rowTop, pointerEvents: "box-none" }}>
          <UnderVoice covered={desk.voice.active() || desk.talk.active()}>
            <ComposerPlusMenu desk={desk} popupWidth={barWidth()} composer={() => bar} />
            <View class="flex-1" style={{ pointerEvents: "none" }} />
            <View class="min-w-0 shrink flex-row items-center gap-0.5" onLayout={(e) => trailingWidth.set(Math.ceil(e.bounds.size.width))}>
              <If when={!desk.question()}>{props.children}</If>
              <If when={desk.voice.available()}>
                <VoiceButton testID={id("mic-btn")} voice={desk.voice} />
              </If>
              <If when={desk.question()}>{(session) => <QuestionActions session={session()} onAnswer={() => desk.answer(session())} />}</If>
              <If when={!desk.question() && desk.running() && !desk.canSend()}>
                <StopButton testID={id("stop-btn")} onPress={() => void desk.stop()} />
              </If>
              <If when={canTalk()}>
                <TalkButton testID={id("talk-btn")} onPress={desk.talk.start} />
              </If>
              <If when={!desk.question() && !canTalk() && (!desk.running() || desk.canSend())}>
                <SendButton
                  testID={id("send-btn")}
                  enabled={desk.canSend()}
                  busy={desk.sending()}
                  onPress={() => void desk.sendDraft("interrupt")}
                />
              </If>
            </View>
          </UnderVoice>
          <If when={voiceBar() === "talk"}>
            <TalkControls talk={desk.talk} voice={desk.voice} heardWords={desk.text().trim().length > 0} onClosed={() => voiceBar.set(null)} />
          </If>
          <If when={voiceBar() === "dictation"}>
            <VoiceControls
              voice={desk.voice}
              onSend={() => desk.voice.finishAndSend(() => void desk.sendDraft("interrupt"))}
              onClosed={() => voiceBar.set(null)}
            />
          </If>
        </View>
      </FloatingSurface>
    </View>
  );
}

export function SelectionComment(props: { desk: ComposerDesk; area: { left: number; width: number } }) {
  const desk = props.desk;
  const note = signal("");
  const target = signal<Quote | null>(null);
  effect(() => {
    const selected = desk.selection();
    if (selected) {
      target.set(selected);
      cleanup(
        keymap.bind(
          "mod+c",
          () => {
            if (untracked(note).length === 0) void Clipboard.writeText(selected.text);
          },
          { when: "always", passThrough: true },
        ),
      );
      return;
    }
    if (untracked(note).trim().length === 0) target.set(null);
  });

  const placed = (bounds: Bounds) => anchorWithin(bounds, 400, props.area);
  const close = () => {
    note.set("");
    target.set(null);
  };
  const send = async () => {
    const about = target();
    const words = note().trim();
    if (!about || !words || desk.sending()) return;
    if (!(await desk.sendAbout(about, words))) return;
    close();
    desk.selection.set(null);
  };

  return (
    <If when={target()?.pageBounds ? target() : null}>
      {(about) => (
        <Overlay anchor={placed(about().pageBounds!).anchor} placement="top" offset={6} onCancel={close}>
          <FloatingSurface
            preset="composer"
            testID={`${desk.prefix}selection-comment`}
            width={placed(about().pageBounds!).width}
            style={{ borderRadius: 999 }}
            class="h-[46px] flex-row items-center gap-1 pl-4 pr-2"
          >
            <Input
              testID={`${desk.prefix}selection-comment-input`}
              autoFocus
              value={note()}
              onChange={(e) => note.set(e.value)}
              placeholder="针对这段话提问"
              submitBehavior="submit"
              onSubmit={() => void send()}
              class="min-w-0 flex-1 text-[15px] text-foreground"
            />
            <SendButton
              testID={`${desk.prefix}selection-comment-send`}
              enabled={note().trim().length > 0}
              busy={desk.sending()}
              onPress={() => void send()}
            />
          </FloatingSurface>
        </Overlay>
      )}
    </If>
  );
}
