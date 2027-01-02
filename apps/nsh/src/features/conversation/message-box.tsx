import { cleanup, effect, type JSX, signal, untracked, type ViewRef } from "nsh";
import { openMacPermissionPane } from "../../api/auth-and-machines";
import type { MessageArrival } from "../../api/types";
import { t } from "../../i18n";
import { hasMarkdownList } from "../../lib/composer-doc";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import { composerBottomControlsWidth } from "../../lib/composer-shared-behavior";
import { mentionsAsText } from "../../lib/mentions";
import { askAttachmentScope } from "../../lib/pending-question";
import { isPhone } from "../../lib/phone";
import { readyAttachmentTokensFor } from "../../lib/question-answer-attachments";
import type { ScopedComposerState } from "../../lib/use-scoped-composer";
import {
  createVoiceConversation,
  resolveVoiceHost,
  type SpokenReply,
  unspokenMessageKey,
} from "../../lib/voice-conversation";
import { createVoiceInput } from "../../lib/voice-input";
import { createVoiceSounds } from "../../lib/voice-sounds";
import { registerShortcutTarget, type WindowShortcutTarget } from "../../lib/window-shortcuts";
import {
  bootstrapData,
  hostConfig,
  pendingAttachmentsFor,
  selectionQuote,
  showToast,
  uploadPastedFiles,
} from "../../store/app-store";
import type { ComposerEditorSession } from "../../ui/composer-editor";
import { createComposerSuggestions } from "./ComposerSuggestions";
import { ComposerQuoteChip, toWindowQuestionControls } from "./ConversationComposer";
import { PendingAttachments } from "./MessageAttachments";
import { PhoneComposer } from "./PhoneComposer.mobile";
import { PhoneVoicePanel } from "./PhoneVoicePanel";
import {
  createQuestionComposerBridge,
  QuestionComposerAttachments,
  QuestionComposerControls,
  QuestionComposerLeading,
  QuestionComposerShell,
} from "./QuestionComposerBridge";
import type { QuestionSession } from "./QuestionPanel";
import { SharedComposerShell } from "./SharedComposerShell";

export interface QuotedWords {
  msgId: string;
  text: string;
}

interface MessageBoxInput {
  /** Before the first layout. */
  startWidth: number;
  ids: { bar: string; input: string; buttons: string; attachments?: string };
  shortcuts: { id: () => string; kind: WindowShortcutTarget["kind"]; live?: () => boolean };
  /** Whose words these are. Speaking ends when it changes. */
  scope: () => string;
  /** Makes the editor; `submit` and `queue` are what its keys do. */
  editor: (keys: { submit: () => void; queue: () => void }) => ComposerEditorSession;
  files: ScopedComposerState;
  quoted: { (): QuotedWords | null; set(next: QuotedWords | null): void };
  selectionSource: () => string;
  question?: () => QuestionSession | null;
  /** What `@` and `/` offer; without it the box offers nothing. */
  suggestions?: Omit<Parameters<typeof createComposerSuggestions>[1], "running" | "attachmentScope">;
  model: () => { label: string; chosen: boolean; thinkingLevels: readonly string[] | null | undefined };
  hasContext?: () => boolean;
  placeholder: () => string;
  /** Something stands over the conversation and takes the keys. */
  covered: () => boolean;
  running: () => boolean;
  sending: () => boolean;
  send: (mode?: MessageArrival) => Promise<boolean>;
  /** Without it a run cannot be stopped from here. */
  stop?: () => Promise<unknown>;
  spoken: () => SpokenReply | null;
  writing: () => string;
  /** Instead of the focus of the editor, for a box that has to be opened first. */
  focus?: () => void;
  focused?: () => boolean;
}

export type MessageBoxState = ReturnType<typeof createMessageBox>;

/** Everything the message box of a conversation does, whosever conversation it is. */
export function createMessageBox(input: MessageBoxInput) {
  const width = signal(input.startWidth);
  let barRef: ViewRef | undefined;
  const composer = input.editor({
    submit: () => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void input.send();
    },
    queue: () => {
      if (!untracked(voice.active) && !untracked(talk.active)) void input.send("queue");
    },
  });

  const suggestions = input.suggestions
    ? createComposerSuggestions(composer.editor, {
        ...input.suggestions,
        running: input.running,
        attachmentScope: input.files.scope,
      })
    : null;
  const stop = input.stop ?? (() => Promise.resolve());

  const voice = createVoiceInput({
    editor: composer.editor,
    host: () => hostConfig(),
    teamId: () => bootstrapData()?.teamId,
    machines: () => bootstrapData()?.machines ?? [],
    onProblem: (problem) =>
      showToast(problem.message, {
        tone: "warn",
        action: problem.settings
          ? {
              label: t("convPane.openSettings"),
              testID: "voice-open-settings",
              onPress: () => void openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);
  const talk = createVoiceConversation({
    voice,
    words: composer.text,
    send: () => input.send("interrupt"),
    stop,
    sending: input.sending,
    running: input.running,
    reply: input.spoken,
    writing: input.writing,
    host: () => resolveVoiceHost(hostConfig, () => bootstrapData()?.teamId),
    onUnspoken: (why) => showToast(t(unspokenMessageKey(why)), { tone: "warn" }),
  });
  createVoiceSounds({ talking: talk.active, hearing: voice.active });
  cleanup(talk.end);
  effect(() => {
    void input.scope();
    untracked(talk.end);
    untracked(voice.leave);
  });

  const placeholder = () => {
    if (talk.active()) {
      if (talk.phase() === "speaking")
        return t(talk.canCutIn() ? "voiceControls.talkCutInPlaceholder" : "voiceControls.talkButtonBreakInPlaceholder");
      return talk.phase() === "listening" && voice.active() ? t("convPane.placeholderListening") : "";
    }
    return voice.active() ? t("convPane.placeholderListening") : input.placeholder();
  };
  const canSend = () => input.files.canSend(composer.text());
  const canTalk = () => !input.running() && !canSend() && voice.available();
  const attached = () => input.files.attachmentsCount() + (input.quoted() ? 1 : 0);
  const hasDraft = () => composer.text().trim().length > 0 || attached() > 0;
  const singleRow = () => {
    const model = input.model();
    return !composerNeedsTwoRows({
      draft: mentionsAsText(composer.text()),
      placeholder: placeholder(),
      composerWidth: width(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: Boolean(input.hasContext?.()),
        hasVoiceButton: voice.available(),
        question: null,
        modelLabel: model.label,
        hasModelChoice: model.chosen,
        thinkingLevels: model.thinkingLevels,
      }),
      attachments: attached(),
      voiceActive: voice.active() || talk.active(),
    });
  };

  const question = () => input.question?.() ?? null;
  const bridge = createQuestionComposerBridge({
    question,
    chatEditor: () => composer,
    chatHasDraft: hasDraft,
    composerWidth: width,
    composerRef: () => barRef,
    canBindTab: () => !input.covered() && (suggestions?.activeKey() ?? null) === null,
    shortcutTargetKind: input.shortcuts.kind,
  });

  const focus = () => {
    if (input.focus) input.focus();
    else composer.editor.focus();
  };
  const append = (text: string) => {
    if (!text) return;
    const existing = untracked(composer.text);
    const sep = existing.length > 0 && !existing.endsWith("\n") && hasMarkdownList(text) ? "\n" : "";
    composer.setText(`${existing}${sep}${text}`);
    focus();
  };
  const quote = (words: QuotedWords) => {
    input.quoted.set(words);
    focus();
  };

  // A card that opens takes the keys, and gives them back when it is folded.
  let seen: { id: string | null; folded: boolean } = { id: null, folded: false };
  effect(() => {
    const session = question();
    const now = { id: session?.card.requestId ?? null, folded: session?.collapsed() ?? false };
    const justFolded = now.id !== null && now.id === seen.id && !seen.folded && now.folded;
    seen = now;
    if (justFolded) focus();
    else if (now.id !== null && !now.folded && untracked(composer.text).trim().length === 0) composer.editor.blur();
  });

  effect(() => {
    if (input.shortcuts.live && !input.shortcuts.live()) return;
    const ownSelection = () => selectionQuote()?.source === input.selectionSource();
    cleanup(
      registerShortcutTarget({
        id: input.shortcuts.id(),
        kind: input.shortcuts.kind,
        isOverlayOpen: input.covered,
        hasTextSelection: ownSelection,
        clearTextSelection: () => {
          if (ownSelection()) selectionQuote.set(null);
        },
        isComposerFocused: () =>
          bridge.editingQuestion()
            ? Boolean(bridge.editor.editor.isFocused)
            : (input.focused?.() ?? Boolean(composer.editor.isFocused)),
        focusComposer: () => {
          if (bridge.editingQuestion()) bridge.editor.editor.focus();
          else focus();
        },
        appendText: (text) => {
          if (!bridge.editingQuestion()) return append(text);
          bridge.editor.setText(`${bridge.editor.text()}${text}`);
          bridge.editor.editor.focus();
        },
        pasteFiles: (paste) =>
          bridge.editingQuestion() ? bridge.onPasteFiles(paste) : uploadPastedFiles(paste, input.files.scope()),
        activeQuestion: () => {
          const session = bridge.activeQuestion();
          const files = session
            ? readyAttachmentTokensFor(
                pendingAttachmentsFor(askAttachmentScope(session.card.requestId, session.step())),
              )
            : [];
          return toWindowQuestionControls(
            session,
            session?.draft() ?? "",
            bridge.blurEditor,
            (one) => void one.submit(),
            files,
          );
        },
      }),
    );
  });

  return {
    ids: input.ids,
    composer,
    files: input.files,
    quoted: input.quoted,
    width,
    bar: () => barRef,
    setBar: (ref: ViewRef) => {
      barRef = ref;
    },
    voice,
    talk,
    placeholder,
    canSend,
    canTalk,
    hasDraft,
    singleRow,
    bridge,
    focus,
    quote,
    suggestions,
    stoppable: () => input.stop !== undefined && input.running(),
    sending: input.sending,
    send: input.send,
    stop,
    onFileDrop: (event: { uris: readonly string[] }) => {
      if (!untracked(bridge.editingQuestion)) return input.files.onFileDrop(event);
      input.files.onFileDragLeave();
      bridge.onDropUris(event.uris);
    },
  };
}

/** The message box: for the chat, or for the question that waits above it. */
export function MessageBox(props: {
  box: MessageBoxState;
  leading: JSX.Element;
  controls: JSX.Element;
  /** On a phone, while the box is small. */
  smallControls?: JSX.Element;
}) {
  const { box } = props;
  const { ids, bridge } = box;
  const header = () => (
    <>
      <ComposerQuoteChip quote={box.quoted} onClear={() => box.quoted.set(null)} />
      <If when={box.files.attachmentsCount() > 0}>
        <PendingAttachments files={box.files.attachments()} scope={box.files.scope()} testID={ids.attachments} />
      </If>
    </>
  );
  const chat = {
    surfaceRef: box.setBar,
    session: box.composer,
    onPasteFiles: box.files.onPasteFiles,
    voice: box.voice,
    talk: box.talk,
    hideSend: false,
    onSend: () => void box.send(),
    onStop: () => void box.stop(),
  };
  const slots = () => [bridge.editingQuestion() ? "question" : "chat"];
  const asking = (slot: string) => slot === "question" && bridge.activeQuestion() !== null;
  return (
    <If
      when={isPhone}
      else={
        <Each of={slots()} key={(slot) => slot}>
          {(slot) =>
            asking(slot()) ? (
              <QuestionComposerShell
                bridge={bridge}
                testID={ids.bar}
                sendTestID={`${ids.buttons}-send-btn`}
                surfaceRef={box.setBar}
              />
            ) : (
              <SharedComposerShell
                {...chat}
                testID={ids.bar}
                inputTestID={ids.input}
                sendTestID={`${ids.buttons}-send-btn`}
                stopTestID={`${ids.buttons}-stop-btn`}
                micTestID={`${ids.buttons}-mic-btn`}
                talkTestID={`${ids.buttons}-talk-btn`}
                placeholder={box.placeholder()}
                canTalk={box.canTalk()}
                canSend={box.canSend()}
                busy={box.sending()}
                running={box.stoppable()}
                singleRow={box.singleRow()}
                stopLabel={t("convPane.stopRun")}
                onQueueSend={() => void box.send("queue")}
                header={header()}
                leading={props.leading}
                controls={props.controls}
              />
            )
          }
        </Each>
      }
    >
      <If
        when={box.voice.active() && !box.talk.active()}
        else={
          <Each of={slots()} key={(slot) => slot}>
            {(slot) =>
              asking(slot()) ? (
                <PhoneComposer
                  surfaceRef={box.setBar}
                  session={bridge.editor}
                  placeholder={bridge.placeholder()}
                  onPasteFiles={bridge.onPasteFiles}
                  canSend={false}
                  busy={bridge.busy()}
                  running={false}
                  attachmentsCount={bridge.attachments().length}
                  hasQuote={false}
                  hasQuestion
                  hideSend
                  onSend={bridge.submitQuestion}
                  header={<QuestionComposerAttachments bridge={bridge} />}
                  leading={<QuestionComposerLeading bridge={bridge} />}
                  collapsedControls={<QuestionComposerControls bridge={bridge} />}
                  expandedControls={<QuestionComposerControls bridge={bridge} />}
                />
              ) : (
                <PhoneComposer
                  {...chat}
                  placeholder={box.placeholder()}
                  canTalk={box.canTalk()}
                  canSend={box.canSend()}
                  busy={box.sending()}
                  running={box.stoppable()}
                  attachmentsCount={box.files.attachmentsCount()}
                  hasQuote={box.quoted() !== null}
                  hasQuestion={false}
                  stopLabel={t("convPane.stopRun")}
                  commandActive={box.suggestions?.activeKey() === "command"}
                  header={header()}
                  leading={props.leading}
                  collapsedControls={props.smallControls}
                  expandedControls={props.controls}
                />
              )
            }
          </Each>
        }
      >
        <PhoneVoicePanel voice={box.voice} onSend={() => box.voice.finishAndSend(() => void box.send())} />
      </If>
    </If>
  );
}
