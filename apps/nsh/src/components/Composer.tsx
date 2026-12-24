import { type Bounds, cleanup, Clipboard, effect, type JSX, keymap, Overlay, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, type RichEditorPastedFiles } from "nsh/base";
import { anchorWithin } from "../lib/anchor-within";
import { animateLayout } from "../lib/animate-layout";
import { type ComposerShape, type Overflow, textUnits } from "../lib/composer-shape";
import { attachmentsOf, uploadPastedFiles } from "../store/app-store";
import { dimmedBehind } from "../ui/app-focus";
import { ComposerEditor, type ComposerEditorSession, createComposerEditor, EDITOR_LINE_PX } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { mentionIcon } from "../ui/mention-icon";
import { Reveal } from "../ui/reveal";
import { type RoundAction, RoundButton } from "../ui/round-button";
import { FILL } from "../ui/surface-tokens";
import type { ComposerDesk, Quote } from "./ComposerDesk";
import { ComposerPlusMenu } from "./ConversationMenus";
import { PendingAttachments } from "./MessageAttachments";
import { QuestionActions, QuestionPanel } from "./QuestionPanel";
import { traceText } from "./WorkTrace";
import { DictateButton, TalkGlow, UnderVoice, VoiceFallbackNotice, VoiceStrip } from "./VoiceControls";

const EDGE = { left: 6, right: 4 };
const PLUS_PX = 34;
const TEXT_GAP = { left: 4, right: 10 };
const BOX = { top: 6, bottom: 4, textTop: 4, textInset: 8, rowTop: 4 };
const PILL = { top: 4, bottom: 4, textTop: 3, rowTop: -25 };

const BUTTON_GAP = 6;

function QuoteChip(props: { desk: ComposerDesk }) {
  return (
    <If when={props.desk.quote()}>
      {(quote) => (
        <View
          testID={`${props.desk.prefix}composer-quote`}
          style={{ borderCurve: "continuous" }}
          class="mb-1 self-start max-w-full flex-row items-center gap-1.5 rounded-card bg-fill py-1 pl-2.5 pr-1"
        >
          <Icon name="quote" size={16} tone="muted" />
          <Text class="min-w-0 shrink text-body text-muted-foreground" style={{ numberOfLines: 1 }}>
            {quote().text}
          </Text>
          <Button
            testID={`${props.desk.prefix}composer-quote-clear`}
            accessibilityLabel="取消引用"
            onPress={() => props.desk.quote.set(null)}
            class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.press}`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        </View>
      )}
    </If>
  );
}

function ComposerBar(props: {
  testID: string;
  inputTestID: string;
  width?: number;
  shape: ComposerShape;
  surfaceRef?: (ref: ViewRef) => void;
  before?: JSX.Element;
  editor: ComposerEditorSession;
  placeholder: string;
  autoFocus?: boolean;
  dimmed?: string;
  onPasteFiles?: (paste: RichEditorPastedFiles) => void;
  onHeight: (height: number) => void;
  onFocused?: (on: boolean) => void;
  leading?: JSX.Element;
  middle?: JSX.Element;
  trailing: JSX.Element;
  trailingWidth: number;
  onButtonsWidth?: (width: number) => void;
}) {
  const pill = () => props.shape === "pill";
  const look = () => (pill() ? PILL : BOX);
  return (
    <FloatingSurface
      preset="composer"
      testID={props.testID}
      width={props.width}
      surfaceRef={props.surfaceRef}
      style={{ paddingLeft: EDGE.left, paddingRight: EDGE.right, paddingTop: look().top, paddingBottom: look().bottom }}
    >
      {props.before}
      <ComposerEditor
        testID={props.inputTestID}
        session={props.editor}
        placeholder={props.placeholder}
        autoFocus={props.autoFocus}
        onPasteFiles={props.onPasteFiles ?? (() => {})}
        onHeight={props.onHeight}
        onFocused={props.onFocused ?? (() => {})}
        class={props.dimmed}
        style={{
          marginTop: look().textTop,
          marginLeft: pill() ? (props.leading ? PLUS_PX + TEXT_GAP.left : BOX.textInset) : BOX.textInset,
          marginRight: pill() ? props.trailingWidth + TEXT_GAP.right : BOX.textInset,
        }}
      />
      <View class={props.dimmed} style={{ marginTop: look().rowTop, pointerEvents: "box-none" }}>
        <View class="h-7 flex-row items-center" style={{ pointerEvents: "box-none" }}>
          {props.leading}
          <View class="h-7 min-w-0 flex-1" style={{ pointerEvents: "box-none" }}>
            {props.middle}
          </View>
          <View
            class="shrink-0 flex-row items-center"
            style={{ gap: BUTTON_GAP }}
            onLayout={(e) => props.onButtonsWidth?.(Math.ceil(e.bounds.size.width))}
          >
            {props.trailing}
          </View>
        </View>
      </View>
    </FloatingSurface>
  );
}

export function Composer(props: { desk: ComposerDesk; placeholder: string; children?: JSX.Element }) {
  const desk = props.desk;
  const id = (name: string) => `${desk.prefix}composer-${name}`;
  const barWidth = signal(0);
  const modelWidth = signal(0);
  const buttonsWidth = signal(0);
  const trailingWidth = () => (buttonsWidth() === 0 ? 0 : modelWidth() + buttonsWidth());
  let bar: ViewRef | undefined;
  effect(() => {
    if (barWidth() === 0 || trailingWidth() === 0) return;
    desk.slot.set(Math.floor(barWidth() - EDGE.left - EDGE.right - PLUS_PX - TEXT_GAP.left - TEXT_GAP.right - trailingWidth()));
  });
  const canTalk = () => !desk.question() && !desk.running() && !desk.canSend() && desk.voice.available();
  const inVoice = () => desk.voice.active() || desk.talk.active();
  const leaveVoice = () => {
    if (desk.talk.active()) return { id: "talk-end", label: traceText().voiceEnd, onPress: desk.talk.end };
    if (desk.voice.active()) return { id: "voice-cancel", label: "取消听写", onPress: desk.voice.cancel };
    return null;
  };
  const mainAction = (): RoundAction => {
    const words = traceText();
    if (desk.talk.active() && desk.talk.phase() !== "listening") {
      return { id: "talk-break-in", label: words.voiceBreakIn, mark: "stop", filled: true, onPress: desk.talk.breakIn };
    }
    const finishing = desk.voice.phase() === "finishing";
    if (desk.talk.active()) {
      return { id: "talk-say", label: words.voiceSay, mark: "send", filled: true, disabled: finishing || !desk.text().trim(), onPress: desk.talk.saidIt };
    }
    if (desk.voice.active()) {
      return {
        id: "voice-send",
        label: "停止并发送",
        mark: "send",
        filled: true,
        disabled: finishing,
        onPress: () => desk.voice.finishAndSend(() => void desk.sendDraft("interrupt")),
      };
    }
    if (desk.running() && !desk.canSend()) return { id: id("stop-btn"), label: "停止运行", mark: "stop", filled: true, onPress: () => void desk.stop() };
    if (canTalk()) return { id: id("talk-btn"), label: words.voiceStart, mark: "talk", filled: true, onPress: desk.talk.start };
    return {
      id: id("send-btn"),
      label: "发送消息",
      mark: "send",
      filled: true,
      disabled: !desk.canSend() || desk.sending(),
      onPress: () => void desk.sendDraft("interrupt"),
    };
  };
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
      <ComposerBar
        testID={id("bar")}
        inputTestID={id("input")}
        shape={desk.shape()}
        surfaceRef={(ref) => {
          bar = ref;
        }}
        before={
          <>
            <TalkGlow talk={desk.talk} voice={desk.voice} width={barWidth()} />
            <QuoteChip desk={desk} />
            <If when={attachmentsOf(desk.files).length > 0}>
              <View class="mb-1">
                <PendingAttachments files={attachmentsOf(desk.files)} />
              </View>
            </If>
          </>
        }
        editor={desk.editor}
        placeholder={placeholder()}
        dimmed={dimmedBehind()}
        onPasteFiles={(paste) => void uploadPastedFiles(desk.files, paste)}
        onHeight={desk.contentGrew}
        onFocused={desk.focused}
        leading={<ComposerPlusMenu desk={desk} popupWidth={barWidth()} composer={() => bar} leave={leaveVoice()} />}
        middle={
          <>
            <UnderVoice covered={inVoice()}>
              <View
                class="min-w-0 shrink flex-row items-center gap-0.5"
                onLayout={(e) => modelWidth.set(Math.ceil(e.bounds.size.width))}
              >
                <If when={!desk.question()}>{props.children}</If>
              </View>
            </UnderVoice>
            <VoiceStrip voice={desk.voice} talk={desk.talk} />
          </>
        }
        trailing={
          <>
            <If when={desk.voice.available() && !desk.talk.active()}>
              <DictateButton testID={id("mic-btn")} voice={desk.voice} />
            </If>
            <If when={inVoice() ? null : desk.question()} else={<RoundButton action={mainAction()} />}>
              {(session) => <QuestionActions session={session()} onAnswer={() => desk.answer(session())} />}
            </If>
          </>
        }
        trailingWidth={trailingWidth()}
        onButtonsWidth={(w) => buttonsWidth.set(w)}
      />
    </View>
  );
}

export function SelectionComment(props: { desk: ComposerDesk; area: { left: number; width: number } }) {
  const desk = props.desk;
  const target = signal<Quote | null>(null);
  const shape = signal<ComposerShape>("pill");
  const buttonsWidth = signal(28);
  let overflow: Overflow | null = null;
  const placed = (bounds: Bounds) => anchorWithin(bounds, 400, props.area);
  const currentSlot = () => {
    const about = untracked(target);
    const width = about?.pageBounds ? placed(about.pageBounds).width : 400;
    return Math.max(1, width - EDGE.left - EDGE.right - BOX.textInset - TEXT_GAP.right - untracked(buttonsWidth));
  };
  const settle = (words: string) => {
    let next: ComposerShape = "pill";
    if (words.includes("\n")) next = "box";
    else if (overflow && words !== "") {
      const fits = (overflow.units * currentSlot()) / overflow.slot - 2;
      next = textUnits(words) < fits ? "pill" : "box";
    }
    if (next === untracked(shape)) return;
    animateLayout();
    shape.set(next);
  };
  const commentEditor = createComposerEditor({
    onSubmit: () => void send(),
    onUserChange: settle,
    mentionIcon,
  });
  const note = commentEditor.text;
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
  effect(() => {
    if (!target()?.pageBounds) return;
    cleanup(keymap.bind({ escape: close }, { when: "always" }));
    queueMicrotask(() => commentEditor.editor.focus());
  });

  const close = () => {
    commentEditor.setText("");
    overflow = null;
    shape.set("pill");
    target.set(null);
  };
  const contentGrew = (height: number) => {
    const words = untracked(note);
    if (untracked(shape) !== "pill" || height <= EDITOR_LINE_PX || words === "") return;
    overflow = { units: textUnits(words), slot: currentSlot() };
    settle(words);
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
          <ComposerBar
            testID={`${desk.prefix}selection-comment`}
            inputTestID={`${desk.prefix}selection-comment-input`}
            width={placed(about().pageBounds!).width}
            shape={shape()}
            editor={commentEditor}
            placeholder="针对这段话提问"
            autoFocus
            onHeight={contentGrew}
            trailingWidth={buttonsWidth()}
            onButtonsWidth={(w) => buttonsWidth.set(w)}
            trailing={
              <RoundButton
                action={{
                  id: `${desk.prefix}selection-comment-send`,
                  label: "发送消息",
                  mark: "send",
                  filled: true,
                  disabled: !note().trim() || desk.sending(),
                  onPress: () => void send(),
                }}
              />
            }
          />
        </Overlay>
      )}
    </If>
  );
}
