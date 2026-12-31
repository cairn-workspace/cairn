import {
  cleanup,
  computed,
  effect,
  type ScrollRef,
  signal,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { openMacPermissionPane } from "../../api/auth-and-machines";
import { t } from "../../i18n";
import { parseSideChatCommand } from "../../lib/btw-command";
import { hasMarkdownList } from "../../lib/composer-doc";
import { draftScopeForView } from "../../lib/composer-drafts";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import {
  composerBottomControlsWidth,
  quotedComposerBody,
  shouldRestoreClearedQuote,
  shouldRestoreDraftText,
  withOptionalQuote,
} from "../../lib/composer-shared-behavior";
import { defaultEffortFor } from "../../lib/format";
import { mentionsAsText } from "../../lib/mentions";
import { drawnPagesOf } from "../../lib/message-attachments";
import {
  createTranscriptScrollState,
} from "../../lib/transcript-follow";
import {
  createSelectionHandlers,
  createTranscriptScroller,
  usePaneArea,
} from "../../lib/transcript-pane";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { createVoiceInput } from "../../lib/voice-input";
import {
  createVoiceConversation,
  resolveVoiceHost,
  unspokenMessageKey,
} from "../../lib/voice-conversation";
import { createVoiceSounds } from "../../lib/voice-sounds";
import { markActiveShortcutTarget, registerShortcutTarget } from "../../lib/window-shortcuts";
import {
  activeView,
  askBtwForScope,
  bootstrapData,
  btwCardFor,
  coordinatorModelChoice,
  hostConfig,
  mediaViewer,
  modelMetaOf,
  onboardingOpen,
  searchOpen,
  selectedModelChoice,
  selectionQuote,
  settingsOpen,
  showToast,
  sideChatAttachmentScope,
  sideChatModelOverrideOf,
  taskModelChoiceOf,
  uploadPastedFiles,
} from "../../store/app-store";
import { createComposerEditor } from "../../ui/composer-editor";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import {
  ComposerQuoteChip,
  SelectionCommentOverlay,
  SideChatModelPicker,
} from "./ConversationComposer";
import { ComposerPlusMenu } from "./ConversationMenus";
import { FileDropOverlay } from "./FileDropOverlay";
import { PendingAttachments } from "./MessageAttachments";
import { SideChatTranscriptBody, TranscriptList } from "./TranscriptList";
import { SharedComposerShell } from "./SharedComposerShell";
import { SubDialogComposerDock } from "./TranscriptOverlays";

export function SideChatTab(props: { scope?: string; active?: boolean }) {
  const scope = () => props.scope ?? draftScopeForView(activeView());
  const selectionSource = () => `side-chat:${scope()}`;
  const shortcutTargetId = () => `side-chat:${scope()}`;
  const attachmentScope = () => sideChatAttachmentScope(scope());
  const scopedComposer = createScopedComposer({ scope: attachmentScope });
  const entry = () => btwCardFor(scope());
  const turns = () => entry()?.turns ?? [];
  const loading = () => Boolean(entry()?.loading);
  const pane = usePaneArea(336);
  const composerWidth = signal(312);
  const composerHeight = signal(72);
  const quoted = signal<{ msgId: string; text: string } | null>(null);
  const farFromLatest = signal(false);
  let composerBarRef: ViewRef | undefined;
  let scrollRef: ScrollRef | undefined;
  const replyViews = new Map<string, ViewRef>();
  const scrollCtrl = createTranscriptScrollState("top-of-reply");

  const activeModelChoice = () => {
    const s = scope();
    const override = sideChatModelOverrideOf(s);
    if (override) return override;
    if (s.startsWith("todo:")) {
      return taskModelChoiceOf(s.slice("todo:".length)) ?? coordinatorModelChoice() ?? selectedModelChoice();
    }
    return coordinatorModelChoice() ?? selectedModelChoice();
  };

  const sendAction = useFallibleAction<"send" | "quote">({ resetOn: () => scope() });
  let lastFailedBody: string | null = null;
  let lastFailedKey: "send" | "quote" = "send";

  const dispatchBtw = async (body: string, key: "send" | "quote") => {
    const activeScope = untracked(scope);
    const modelOverride = untracked(() => sideChatModelOverrideOf(activeScope)?.modelId);
    const prevCount = untracked(turns).length;
    let sent = false;
    const ok = await sendAction.run(
      async () => {
        sent = await askBtwForScope(activeScope, body, modelOverride);
        if (!sent) return { ok: false, error: t("btw.failedFallback") };
        const nextTurns = untracked(turns);
        const latest = nextTurns.length > prevCount ? nextTurns.at(-1) : undefined;
        if (latest?.error) return { ok: false, error: latest.error };
        return { ok: true };
      },
      { key, fallbackError: t("btw.failedFallback") },
    );
    if (ok) {
      lastFailedBody = null;
    } else {
      lastFailedBody = body;
      lastFailedKey = key;
    }
    return { ok, sent };
  };

  const sendDraft = async (): Promise<boolean> => {
    const raw = untracked(composer.text).trim();
    const quote = untracked(quoted);
    if (!untracked(() => scopedComposer.canSend(raw)) || untracked(loading) || sendAction.pending()) return false;
    const parsed = parseSideChatCommand(raw);
    const questionText = parsed.isSideChat ? parsed.question : raw;
    if (!questionText && scopedComposer.attachmentsCount() === 0) return false;
    const body = questionText ? withOptionalQuote(quote?.text, questionText) : quote?.text ? withOptionalQuote(quote.text, "") : "";
    scrollCtrl.onSend();
    if (quote) quoted.set(null);
    composer.setText("");
    const { ok, sent } = await dispatchBtw(body, "send");
    const afterSend = { ok: sent, currentText: untracked(composer.text) };
    if (shouldRestoreDraftText(afterSend)) {
      composer.setText(raw);
      if (quote && shouldRestoreClearedQuote({ ok: sent, currentQuotePresent: Boolean(untracked(quoted)) })) {
        quoted.set(quote);
      }
    }
    return ok;
  };

  const retryFailedSend = async () => {
    if (untracked(loading) || sendAction.pending()) return;
    if (untracked(composer.text).trim().length > 0) {
      await sendDraft();
      return;
    }
    if (!lastFailedBody) return;
    scrollCtrl.onSend();
    await dispatchBtw(lastFailedBody, lastFailedKey);
  };

  const sendQuotedBtw = async (quotedText: string, note: string): Promise<boolean> => {
    const body = quotedComposerBody(quotedText, note);
    scrollCtrl.onSend();
    const { ok } = await dispatchBtw(body, "quote");
    return ok;
  };

  const composer = createComposerEditor(
    () => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    undefined,
    undefined,
    () => {
      const last = untracked(turns).findLast((turn) => turn.question.trim().length > 0)?.question;
      if (last) composer.setText(last);
    },
  );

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
              testID: "side-chat-voice-open-settings",
              onPress: () => void openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);
  const talk = createVoiceConversation({
    voice,
    words: composer.text,
    send: () => sendDraft(),
    stop: async () => {},
    sending: () => sendAction.pending(),
    running: loading,
    reply: () => {
      const last = turns().findLast((turn) => Boolean(turn.answer?.trim()));
      return last && last.answer ? { id: String(last.id), text: last.answer } : null;
    },
    writing: () => {
      if (!loading()) return "";
      return turns().at(-1)?.answer ?? "";
    },
    host: () => resolveVoiceHost(hostConfig, () => bootstrapData()?.teamId),
    onUnspoken: (why) => showToast(t(unspokenMessageKey(why)), { tone: "warn" }),
  });
  createVoiceSounds({ talking: talk.active, hearing: voice.active });
  cleanup(talk.end);

  const scroller = createTranscriptScroller({
    ctrl: scrollCtrl,
    farFromLatest,
    getScrollRef: () => scrollRef,
    getReplyView: (key) => replyViews.get(key),
    scrollMeta: () => ({
      hasEarlier: false,
      earlierLoading: false,
      earlierError: false,
      running: loading(),
    }),
  });

  effect(() => {
    const list = turns();
    const lastTurn = list.at(-1);
    const key = lastTurn?.answer ? `side-chat-${lastTurn.id}` : null;
    scroller.syncReplyFollow({ latestReplyKey: key, hasItems: list.length > 0 });
  });
  cleanup(scroller.dispose);

  const turnPages = computed(() =>
    drawnPagesOf(turns().flatMap((turn) => [turn.question, ...(turn.answer ? [turn.answer] : [])])),
  );

  const canTalk = () => !loading() && !canSend() && voice.available();
  const placeholder = () => {
    if (talk.active()) {
      if (talk.phase() === "speaking") {
        return talk.canCutIn()
          ? t("voiceControls.talkCutInPlaceholder")
          : t("voiceControls.talkButtonBreakInPlaceholder");
      }
      return talk.phase() === "listening" && voice.active() ? t("convPane.placeholderListening") : "";
    }
    return voice.active() ? t("convPane.placeholderListening") : t("btw.placeholder");
  };
  const modelMeta = () => modelMetaOf(activeModelChoice());
  const composerSingleRow = () =>
    !composerNeedsTwoRows({
      draft: mentionsAsText(composer.text()),
      placeholder: placeholder(),
      composerWidth: composerWidth(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: false,
        hasVoiceButton: voice.available(),
        question: null,
        modelLabel: activeModelChoice()?.label || t("composer.selectModel"),
        hasModelChoice: Boolean(activeModelChoice()),
        thinkingLevel:
          activeModelChoice()?.thinkingLevel ??
          defaultEffortFor(modelMeta()?.thinkingLevels, modelMeta()?.thinkingDefault),
      }),
      attachments: scopedComposer.attachmentsCount() + (quoted() ? 1 : 0),
      voiceActive: voice.active(),
    });

  const canSend = () => scopedComposer.canSend(composer.text());
  const overlayOpen = () =>
    Boolean(props.active === false || settingsOpen() || searchOpen() || mediaViewer() || onboardingOpen());
  const focusSideChatComposer = () => composer.editor.focus();
  const appendSideChatComposer = (text: string) => {
    if (!text) return;
    const existing = untracked(composer.text);
    const sep = existing.length > 0 && !existing.endsWith("\n") && hasMarkdownList(text) ? "\n" : "";
    composer.setText(`${existing}${sep}${text}`);
    composer.editor.focus();
  };
  effect(() => {
    const id = shortcutTargetId();
    cleanup(
      registerShortcutTarget({
        id,
        kind: "side-chat",
        isOverlayOpen: overlayOpen,
        hasTextSelection: () => selectionQuote()?.source === selectionSource(),
        clearTextSelection: () => {
          if (selectionQuote()?.source === selectionSource()) selectionQuote.set(null);
        },
        isComposerFocused: () => composer.editor.isFocused,
        focusComposer: focusSideChatComposer,
        appendText: appendSideChatComposer,
        pasteFiles: (paste) => uploadPastedFiles(paste, attachmentScope()),
        activeQuestion: () => null,
      }),
    );
  });
  let wasActive = false;
  effect(() => {
    const isActive = props.active === true;
    if (isActive && !wasActive) {
      const targetId = shortcutTargetId();
      queueMicrotask(() => markActiveShortcutTarget(targetId));
    }
    wasActive = isActive;
  });
  const handleQuote = (snippet: { msgId: string; text: string }) => {
    quoted.set(snippet);
    composer.editor.focus();
  };
  const selectionHandlers = createSelectionHandlers(
    selectionSource,
    (text) => handleQuote({ msgId: "menu", text }),
    () => void pane.refresh(),
  );

  return (
    <TranscriptQuoteContext.Provider value={{ onQuote: handleQuote }}>
      <View
        testID="side-chat-tab"
        focusable
        onFocus={() => markActiveShortcutTarget(shortcutTargetId())}
        onTouchStartCapture={() => markActiveShortcutTarget(shortcutTargetId())}
        onFileDragEnter={scopedComposer.onFileDragEnter}
        onFileDragLeave={scopedComposer.onFileDragLeave}
        onFileDrop={scopedComposer.onFileDrop}
        ref={(ref) => {
          pane.setRef(ref);
        }}
        onLayout={(e) => {
          pane.onLayout(e.bounds.size.width);
          scrollCtrl.noteViewportHeight(e.bounds.size.height);
        }}
        class="flex-1"
      >
        <TranscriptList
          testID="side-chat-scroll"
          surface="panel"
          foot={composerHeight()}
          scrollRef={(ref) => {
            scrollRef = ref;
          }}
          scroller={scroller}
          contentClass={`grow px-4 pb-4 gap-4 ${TEXT_SELECTION_CLASS}`}
          contentStyle={{ paddingTop: 8 }}
          spacerHeight={Math.max(0, composerHeight() - 8)}
        >
          <SideChatTranscriptBody
            turns={turns}
            drawnPages={turnPages}
            selectionHandlers={selectionHandlers}
            onReplyView={(key, el) => {
              if (el) replyViews.set(key, el);
              else replyViews.delete(key);
            }}
          />
        </TranscriptList>

        <SelectionCommentOverlay
          testID="side-chat-selection-comment"
          source={selectionSource()}
          area={pane.area()}
          busy={loading}
          onSend={sendQuotedBtw}
        />

        <SubDialogComposerDock
          farFromLatest={farFromLatest}
          composerHeight={composerHeight}
          composerWidth={composerWidth}
          onJumpToLatest={scroller.jumpToLatest}
          voice={voice}
        >
          <>
            <InlineErrorSlot
              testID="side-chat-send-error"
              compact
              class="pb-1.5"
              message={sendAction.error()}
              onRetry={() => void retryFailedSend()}
              onDismiss={() => {
                lastFailedBody = null;
                sendAction.clearError();
              }}
            />
            <SharedComposerShell
              testID="side-chat-composer-bar"
              inputTestID="side-chat-composer-input"
              sendTestID="side-chat-send-btn"
              micTestID="side-chat-mic-btn"
              talkTestID="side-chat-talk-btn"
              surfaceRef={(r) => {
                composerBarRef = r;
              }}
              session={composer}
              placeholder={placeholder()}
              onPasteFiles={scopedComposer.onPasteFiles}
              voice={voice}
              talk={talk}
              canTalk={canTalk()}
              canSend={canSend()}
              busy={loading()}
              singleRow={composerSingleRow()}
              header={
                <>
                  <ComposerQuoteChip quote={quoted} onClear={() => quoted.set(null)} />
                  <If when={scopedComposer.attachmentsCount() > 0}>
                    <PendingAttachments
                      files={scopedComposer.attachments()}
                      scope={attachmentScope()}
                      testID={`side-chat-pending-attachments-${scope()}`}
                    />
                  </If>
                </>
              }
              leading={
                <ComposerPlusMenu
                  quiet={false}
                  popupWidth={composerWidth()}
                  composer={() => composerBarRef}
                  popoverTestID="side-chat-plus-popover"
                  triggerTestID="side-chat-plus-btn"
                  onPickFiles={scopedComposer.pickFiles}
                  onPickImages={scopedComposer.pickImages}
                />
              }
              controls={<SideChatModelPicker scope={scope} />}
              onSend={() => void sendDraft()}
            />
          </>
        </SubDialogComposerDock>
        <FileDropOverlay active={scopedComposer.fileDropActive()} />
      </View>
    </TranscriptQuoteContext.Provider>
  );
}
