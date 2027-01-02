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
import { t } from "../../i18n";
import { parseSideChatCommand } from "../../lib/btw-command";
import { draftScopeForView } from "../../lib/composer-drafts";
import {
  quotedComposerBody,
  shouldRestoreClearedQuote,
  shouldRestoreDraftText,
  withOptionalQuote,
} from "../../lib/composer-shared-behavior";
import { drawnPagesOf } from "../../lib/message-attachments";
import {
  createTranscriptScrollState,
} from "../../lib/transcript-follow";
import {
  createTranscriptScroller,
  usePaneArea,
} from "../../lib/transcript-pane";
import { createTranscriptQuote, TranscriptQuoteContext } from "../../lib/transcript-quote";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { markActiveShortcutTarget } from "../../lib/window-shortcuts";
import {
  activeView,
  askBtwForScope,
  btwCardFor,
  coordinatorModelChoice,
  mediaViewer,
  modelMetaOf,
  onboardingOpen,
  searchOpen,
  selectedModelChoice,
  settingsOpen,
  sideChatAttachmentScope,
  sideChatModelOverrideOf,
  taskModelChoiceOf,
} from "../../store/app-store";
import { createComposerEditor } from "../../ui/composer-editor";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { SelectionCommentOverlay, SideChatModelPicker } from "./ConversationComposer";
import { ComposerPlusMenu } from "./ConversationMenus";
import { FileDropOverlay } from "./FileDropOverlay";
import { SideChatTranscriptBody, TranscriptList } from "./TranscriptList";
import { createMessageBox, MessageBox, type QuotedWords } from "./message-box";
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
  const composerHeight = signal(72);
  const quoted = signal<QuotedWords | null>(null);
  const farFromLatest = signal(false);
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

  const box = createMessageBox({
    startWidth: 312,
    ids: {
      bar: "side-chat-composer-bar",
      input: "side-chat-composer-input",
      buttons: "side-chat",
      attachments: `side-chat-pending-attachments-${untracked(scope)}`,
    },
    shortcuts: { id: shortcutTargetId, kind: "side-chat" },
    scope,
    editor: (keys) =>
      createComposerEditor(keys.submit, undefined, undefined, () => {
        const last = untracked(turns).findLast((turn) => turn.question.trim().length > 0)?.question;
        if (last) composer.setText(last);
      }),
    files: scopedComposer,
    quoted,
    selectionSource,
    model: () => ({
      label: activeModelChoice()?.label || t("composer.selectModel"),
      chosen: Boolean(activeModelChoice()),
      thinkingLevels: modelMetaOf(activeModelChoice())?.thinkingLevels,
    }),
    placeholder: () => t("btw.placeholder"),
    covered: () =>
      Boolean(props.active === false || settingsOpen() || searchOpen() || mediaViewer() || onboardingOpen()),
    running: loading,
    sending: () => loading() || sendAction.pending(),
    send: () => sendDraft(),
    spoken: () => {
      const last = turns().findLast((turn) => Boolean(turn.answer?.trim()));
      return last && last.answer ? { id: String(last.id), text: last.answer } : null;
    },
    writing: () => (loading() ? (turns().at(-1)?.answer ?? "") : ""),
  });
  const { composer, voice } = box;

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

  let wasActive = false;
  effect(() => {
    const isActive = props.active === true;
    if (isActive && !wasActive) {
      const targetId = shortcutTargetId();
      queueMicrotask(() => markActiveShortcutTarget(targetId));
    }
    wasActive = isActive;
  });
  const transcriptQuote = createTranscriptQuote(selectionSource, box.quote, () => void pane.refresh());

  return (
    <TranscriptQuoteContext.Provider value={transcriptQuote}>
      <View
        testID="side-chat-tab"
        focusable
        onFocus={() => markActiveShortcutTarget(shortcutTargetId())}
        onTouchStartCapture={() => markActiveShortcutTarget(shortcutTargetId())}
        onFileDragEnter={scopedComposer.onFileDragEnter}
        onFileDragLeave={scopedComposer.onFileDragLeave}
        onFileDrop={box.onFileDrop}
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
          composerWidth={box.width}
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
            <MessageBox
              box={box}
              leading={
                <ComposerPlusMenu
                  quiet={false}
                  popupWidth={box.width()}
                  composer={box.bar}
                  popoverTestID="side-chat-plus-popover"
                  triggerTestID="side-chat-plus-btn"
                  onPickFiles={scopedComposer.pickFiles}
                  onPickImages={scopedComposer.pickImages}
                />
              }
              controls={<SideChatModelPicker scope={scope} />}
            />
          </>
        </SubDialogComposerDock>
        <FileDropOverlay active={scopedComposer.fileDropActive()} />
      </View>
    </TranscriptQuoteContext.Provider>
  );
}
