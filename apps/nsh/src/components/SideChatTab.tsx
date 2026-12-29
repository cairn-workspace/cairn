import {
  cleanup,
  computed,
  effect,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { t } from "../i18n";
import { parseSideChatCommand } from "../lib/btw-command";
import { draftScopeForView } from "../lib/composer-drafts";
import { composerNeedsTwoRows } from "../lib/composer-layout";
import {
  composerBottomControlsWidth,
  quotedComposerBody,
  shouldRestoreClearedQuote,
  shouldRestoreDraftText,
  withOptionalQuote,
} from "../lib/composer-shared-behavior";
import { defaultEffortFor } from "../lib/format";
import { mentionsAsText } from "../lib/mentions";
import { drawnPagesOf } from "../lib/message-attachments";
import {
  createTranscriptScrollState,
} from "../lib/transcript-follow";
import {
  createSelectionHandlers,
  createSubTranscriptScroller,
  usePaneArea,
} from "../lib/transcript-pane";
import { TranscriptQuoteContext } from "../lib/transcript-quote";
import { createVoiceInput } from "../lib/voice-input";
import {
  activeView,
  askBtwForScope,
  bootstrapData,
  btwCardFor,
  coordinatorModelChoice,
  hostConfig,
  modelMetaOf,
  selectedModelChoice,
  showToast,
  sideChatModelOverrideOf,
  taskModelChoiceOf,
} from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { LoadingLine } from "../ui/loading";
import { EmptyState } from "../ui/search-field";
import { TEXT_SELECTION_CLASS } from "../ui/surface-tokens";
import { TopBarScroll } from "../ui/top-bar";
import {
  ComposerQuoteChip,
  SelectionCommentOverlay,
  SideChatModelPicker,
} from "./ConversationComposer";
import { AssistantReply } from "./ConversationMessageParts";
import { UserBubble } from "./MessageAttachments";
import { SharedComposerShell } from "./SharedComposerShell";
import { SubDialogComposerDock } from "./TranscriptOverlays";

export function SideChatTab(props: { scope?: string }) {
  const scope = () => props.scope ?? draftScopeForView(activeView());
  const selectionSource = () => `side-chat:${scope()}`;
  const entry = () => btwCardFor(scope());
  const turns = () => entry()?.turns ?? [];
  const loading = () => Boolean(entry()?.loading);
  const pane = usePaneArea(336);
  const composerWidth = signal(312);
  const composerHeight = signal(72);
  const quoted = signal<{ msgId: string; text: string } | null>(null);
  const farFromLatest = signal(false);
  let scrollRef: ScrollRef | undefined;
  let replyAnchorTimer: ReturnType<typeof setTimeout> | undefined;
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

  const sendDraft = async () => {
    const raw = untracked(composer.text).trim();
    const quote = untracked(quoted);
    if (!raw || untracked(loading)) return;
    const parsed = parseSideChatCommand(raw);
    const questionText = parsed.isSideChat ? parsed.question : raw;
    if (!questionText) return;
    const body = withOptionalQuote(quote?.text, questionText);
    scrollCtrl.onSend();
    if (quote) quoted.set(null);
    composer.setText("");
    const modelOverride = untracked(() => sideChatModelOverrideOf(scope())?.modelId);
    const ok = await askBtwForScope(untracked(scope), body, modelOverride);
    const afterSend = { ok, currentText: untracked(composer.text) };
    if (shouldRestoreDraftText(afterSend)) {
      composer.setText(raw);
      if (quote && shouldRestoreClearedQuote({ ok, currentQuotePresent: Boolean(untracked(quoted)) })) {
        quoted.set(quote);
      }
    }
  };

  const sendQuotedBtw = async (quotedText: string, note: string): Promise<boolean> => {
    const body = quotedComposerBody(quotedText, note);
    scrollCtrl.onSend();
    const modelOverride = untracked(() => sideChatModelOverrideOf(scope())?.modelId);
    return askBtwForScope(untracked(scope), body, modelOverride);
  };

  const composer = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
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

  const scroller = createSubTranscriptScroller({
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
    onCancelFollow: () => clearTimeout(replyAnchorTimer),
  });

  effect(() => {
    const list = turns();
    const lastTurn = list.at(-1);
    const key = lastTurn?.answer ? `side-chat-${lastTurn.id}` : null;
    const { shouldAnchorReplyTop } = scrollCtrl.onReplyKey(key);
    if (shouldAnchorReplyTop && key) {
      clearTimeout(replyAnchorTimer);
      replyAnchorTimer = setTimeout(() => void scroller.anchorReplyTop(key), 60);
    } else if (
      !key &&
      list.length > 0 &&
      scrollCtrl.snapshot().pinned &&
      !scrollCtrl.snapshot().held &&
      !scrollCtrl.snapshot().userDragging
    ) {
      clearTimeout(replyAnchorTimer);
      replyAnchorTimer = setTimeout(() => {
        const snap = scrollCtrl.snapshot();
        if (snap.pinned && !snap.held && !snap.userDragging) {
          scrollCtrl.noteProgrammaticScrollToEnd();
          scrollRef?.scrollToEnd({ animated: false });
        }
      }, 60);
    }
  });
  cleanup(() => clearTimeout(replyAnchorTimer));

  const turnPages = computed(() =>
    drawnPagesOf(turns().flatMap((turn) => (turn.answer ? [turn.answer] : []))),
  );

  const placeholder = () =>
    voice.active() ? t("convPane.placeholderListening") : t("btw.placeholder");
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
      attachments: quoted() ? 1 : 0,
      voiceActive: voice.active(),
    });

  const canSend = () => composer.text().trim().length > 0;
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
        ref={(ref) => {
          pane.setRef(ref);
        }}
        onLayout={(e) => {
          pane.onLayout(e.bounds.size.width);
          scrollCtrl.noteViewportHeight(e.bounds.size.height);
        }}
        class="flex-1"
      >
        <TopBarScroll
          testID="side-chat-scroll"
          surface="panel"
          foot={composerHeight()}
          ref={(ref) => {
            scrollRef = ref;
          }}
          onScroll={scroller.onScroll}
          onWheel={scroller.onWheel}
          onScrollBarDrag={scroller.onScrollBarDrag}
          onScrollDragStart={scroller.onScrollDragStart}
          onScrollDragEnd={scroller.onScrollDragEnd}
          contentClass={`grow px-4 pb-4 gap-4 ${TEXT_SELECTION_CLASS}`}
          contentStyle={{ paddingTop: 8 }}
        >
          <If when={turns().length === 0}>
            <View testID="side-chat-empty" class="flex-1 justify-center">
              <EmptyState title={t("btw.title")} detail={t("btw.emptyState")} />
            </View>
          </If>

          <View
            selectable
            onSelectionChange={selectionHandlers.onSelectionChange}
            selectionMenu={selectionHandlers.selectionMenu}
            class="gap-4"
          >
            <Each of={turns()} key={(turn) => String(turn.id)}>
              {(turn) => (
                <View testID={`side-chat-turn-${turn().id}`} class="w-full gap-3">
                  <View class="items-end">
                    <UserBubble text={turn().question} at={turn().createdAt} />
                  </View>
                  <If when={turn().loading && !turn().answer}>
                    <LoadingLine testID="side-chat-loading" label={t("btw.thinking")} />
                  </If>
                  <If when={turn().answer}>
                    {(answer) => (
                      <View
                        ref={(el) => {
                          const key = `side-chat-${turn().id}`;
                          if (el) replyViews.set(key, el);
                          else replyViews.delete(key);
                        }}
                      >
                        <AssistantReply
                          text={answer()}
                          msgId={`side-chat-${turn().id}`}
                          at={turn().createdAt}
                          streaming={turn().loading}
                          drawnPages={turnPages()}
                        />
                      </View>
                    )}
                  </If>
                  <If when={!turn().loading && Boolean(turn().contextTruncated) && Boolean(turn().answer)}>
                    <Text testID="side-chat-truncated-note" class="text-[11px] leading-[15px] text-muted-foreground">
                      {t("btw.truncatedFallback")}
                    </Text>
                  </If>
                  <If when={turn().error}>
                    {(err) => (
                      <Text testID="side-chat-error" class="text-[13px] leading-[19px] text-status-error">
                        {err()}
                      </Text>
                    )}
                  </If>
                </View>
              )}
            </Each>
          </View>

          <View
            onLayout={(e) => {
              scroller.onSpacerLayout(e.bounds.origin.y + e.bounds.size.height);
            }}
            style={{ height: Math.max(0, composerHeight() - 8) }}
          />
        </TopBarScroll>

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
          <SharedComposerShell
            testID="side-chat-composer-bar"
            inputTestID="side-chat-composer-input"
            sendTestID="side-chat-send-btn"
            micTestID="side-chat-mic-btn"
            session={composer}
            placeholder={placeholder()}
            voice={voice}
            canSend={canSend()}
            busy={loading()}
            singleRow={composerSingleRow()}
            header={<ComposerQuoteChip quote={quoted} onClear={() => quoted.set(null)} />}
            controls={<SideChatModelPicker scope={scope} />}
            onSend={() => void sendDraft()}
          />
        </SubDialogComposerDock>
      </View>
    </TranscriptQuoteContext.Provider>
  );
}
