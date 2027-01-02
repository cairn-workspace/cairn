import {
  cleanup,
  computed,
  effect,
  linkedSignal,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { fetchOarContextBreakdown } from "../../api/cairn-client";
import type { MessageArrival } from "../../api/types";
import { parseSideChatCommand } from "../../lib/btw-command";
import {
  quotedComposerBody,
  shouldRestoreClearedQuote,
  withOptionalQuote,
} from "../../lib/composer-shared-behavior";
import { lastSentConversationText, lastSentOarText } from "../../lib/composer-recall";
import { evalReadOnly } from "../../lib/eval-readonly";
import { extractMessageText, isPureSystemNoise, phaseTone } from "../../lib/format";
import { resolveRunningArrival } from "../../lib/running-arrival";
import { markActiveShortcutTarget } from "../../lib/window-shortcuts";
import { pendingQuestionsForTask } from "../../lib/pending-question";
import { approvalCard } from "../../lib/approval";
import { drawnPagesOf } from "../../lib/message-attachments";
import { t as tr } from "../../i18n";
import { resolveTaskAccountState } from "../../lib/task-account";
import { preparingLabel } from "../../lib/task-standing";
import { registerTraceScrollHold } from "../../lib/trace-scroll-hold";
import {
  createTranscriptScrollState,
  latestTurnReplyKey,
} from "../../lib/transcript-follow";
import {
  createTranscriptScroller,
  usePaneArea,
} from "../../lib/transcript-pane";
import { createTranscriptQuote, TranscriptQuoteContext } from "../../lib/transcript-quote";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { latestSpokenReplyFromTranscript, latestWritingFromTranscript } from "../../lib/voice-conversation";
import {
  projectConversationTimeline,
  type TraceItem,
  taskCheckoutBranch,
  visibleReply,
} from "../../lib/work-trace";
import {
  allTodos,
  answerTaskApproval,
  appZoom,
  bootstrapData,
  ensureTodoDetail,
  traceLocale,
  hostConfig,
  loadTaskModel,
  mediaViewer,
  messages,
  modelMetaOf,
  onboardingOpen,
  searchOpen,
  settingsOpen,
  loadEarlierTaskThreadRecords,
  hasEarlierTaskThreadRecords,
  openSideChatTab,
  reloadTaskThread,
  rightWidth,
  runTodoAction,
  selectView,
  sendQueuedTaskThreadInput,
  sendTaskThreadMessage,
  serverAccountHost,
  settledQuestions,
  stopTaskThreadRun,
  taskContextOf,
  taskModelChoiceOf,
  outboxForWorker,
  withdrawQueuedTaskThreadInput,
  taskAttachmentScope,
  pendingInputs,
  taskThreadOf,
} from "../../store/app-store";
import { GlassFill } from "../../ui/glass-fill";
import { ContextRing, MacButton } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { Reveal } from "../../ui/reveal";
import { TopBarScroll } from "../../ui/top-bar";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import {
  createManagedComposer,
  SelectionCommentOverlay,
  TaskModelPicker,
} from "../conversation/ConversationComposer";
import { LatestButton } from "../conversation/ConversationFind";
import { ConversationSurface } from "../conversation/ConversationSurface";
import { SubDialogComposerDock } from "../conversation/TranscriptOverlays";
import { createConversationFoot } from "../conversation/conversation-foot";
import { QuestionPanel } from "../conversation/QuestionPanel";
import { ComposerSuggestionPanel } from "../conversation/ComposerSuggestions";
import { ComposerPlusMenu } from "../conversation/ConversationMenus";
import { FileDropOverlay } from "../conversation/FileDropOverlay";
import { createMessageBox, MessageBox, type QuotedWords } from "../conversation/message-box";
import { limitSignIn } from "./TaskLimitNotice";
import { MachineHandoffBanner } from "../shell/MachineHandoffBanner";
import { HelperTrace } from "../conversation/ConversationMenus";
import { taskOriginConversation } from "../../lib/task-origin";
import { LegacyTaskMessagesBody, TranscriptList } from "../conversation/TranscriptList";

export function TaskThreadTab(props: { todoId: string; active?: boolean }) {
  const todo = computed(() => allTodos().find((t) => t.id === props.todoId));
  const archived = computed(() => todo()?.archivedAt != null);
  effect(() => {
    const id = props.todoId;
    const sessionId = todo()?.oarSessionId ?? null;
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId ?? null;
    untracked(() => {
      void ensureTodoDetail(id);
      if (host && teamId && sessionId) void loadTaskModel(id);
    });
  });
  const thread = () => taskThreadOf(props.todoId);
  const helper = () => thread().helperView;
  const isOar = () => Boolean(todo()?.oarSessionId);
  const running = computed(() => isOar() && phaseTone(todo()?.phase) === "running");
  let prevGroupedOar: TraceItem[] | undefined;
  const groupedOar = computed(() => {
    prevGroupedOar = projectConversationTimeline({
      mode: "worker",
      records: thread().records,
      active: running(),
      previous: prevGroupedOar,
    }).items;
    return prevGroupedOar;
  });
  const checkoutBranch = computed(() => taskCheckoutBranch(thread().records));
  const taskOrigin = computed(() => taskOriginConversation(todo(), bootstrapData(), traceLocale()));
  const unechoedInputs = computed(() =>
    pendingInputs().filter((p) => p.sessionId === todo()?.oarSessionId),
  );
  const offlineWorkerMessages = computed(() => outboxForWorker(hostConfig(), props.todoId));
  const queuedOarInputs = computed(() => {
    const sid = todo()?.oarSessionId;
    const session = thread().session;
    return sid && session?.id === sid ? (session.queuedInputs ?? []) : [];
  });
  const hasEarlier = computed(() => hasEarlierTaskThreadRecords(props.todoId));
  const visibleMessages = computed(() => thread().messages.filter((m) => !isPureSystemNoise(m)));
  const firstUserIdx = computed(() => visibleMessages().findIndex((m) => m.role === "user"));
  const taskReplies = computed(() =>
    isOar()
      ? groupedOar().flatMap((item) => (item.kind === "assistant" || item.kind === "user" ? [item.text] : []))
      : visibleMessages().flatMap((m) =>
          m.role === "user"
            ? [extractMessageText(m.content)]
            : m.role === "assistant"
              ? [extractMessageText(visibleReply(m.content))]
              : [],
        ),
  );
  const taskDrawnPages = computed(() => drawnPagesOf(taskReplies()));
  const taskRequest = () => (todo()?.spec ?? "").trim();
  const showBeforeLog = () => {
    const t = todo();
    if (!t) return false;
    if (!t.oarSessionId && !t.latestBuildId) return true;
    return (
      isOar() &&
      !helper() &&
      !thread().recordsLoading &&
      !thread().recordsError &&
      groupedOar().length === 0 &&
      unechoedInputs().length === 0 &&
      Boolean(preparingLabel(t.execution?.preparing))
    );
  };

  const taskAccount = computed(() =>
    resolveTaskAccountState({
      session: thread().session,
      todo: todo() ?? null,
      machines: bootstrapData()?.machines ?? [],
      serverHost: serverAccountHost(),
      records: thread().records,
    }),
  );

  const selectionSource = `todo:${props.todoId}`;
  const seededRightWidth = Math.max(240, Math.round(untracked(rightWidth)));
  const pane = usePaneArea(seededRightWidth);
  const paneHeight = signal(640);
  const attachmentScope = () => taskAttachmentScope(props.todoId);
  const shortcutTargetId = `task-thread:${props.todoId}`;
  const overlayOpen = () => Boolean(props.active === false || settingsOpen() || searchOpen() || mediaViewer() || onboardingOpen() || helper());
  const scopedComposer = createScopedComposer({ scope: attachmentScope });
  const composerHeight = signal(72);
  const quoted = signal<QuotedWords | null>(null);
  const farFromLatest = signal(false);
  const initialBottomSettled = linkedSignal<boolean>(() => {
    void helper()?.session.id;
    return false;
  });
  let initialSettleTimer: ReturnType<typeof setTimeout> | undefined;
  let prevHasItems = false;
  let scrollRef: ScrollRef | undefined;
  let prevHelperId: string | undefined;
  const assistantViews = new Map<string, ViewRef>();
  const scrollCtrl = createTranscriptScrollState("bottom");
  cleanup(() => clearTimeout(initialSettleTimer));

  const scope = `todo:${props.todoId}`;

  const pendingApprovals = computed(() =>
    helper()
      ? []
      : groupedOar().flatMap((row) =>
          row.approval && !row.approval.answered && !settledQuestions().has(row.approval.requestId)
            ? [row.approval]
            : [],
        ),
  );
  const sendAction = useFallibleAction<"send" | "quote" | "approval">({ resetOn: () => props.todoId });
  let lastFailedSend: { body: string; arrival?: MessageArrival; sideChat?: string; key: "send" | "quote" } | null = null;

  const waitingQuestions = () => {
    const current = todo();
    if (helper() || !current) return [];
    const approvals = pendingApprovals();
    const latest = approvals.at(-1);
    const waiting = [
      ...(latest ? [latest, ...approvals.slice(0, -1)] : []).map((ask) => ({ card: approvalCard(ask, tr("approval.title")), threadId: null })),
      ...pendingQuestionsForTask({ todo: current, messages: messages(), bootstrap: bootstrapData(), settled: settledQuestions() }),
    ];
    return waiting.filter((one, at) => waiting.findIndex((other) => other.card.requestId === one.card.requestId) === at);
  };
  const foot = createConversationFoot(
    () => ({ waiting: waitingQuestions(), quick: false, replies: [] }),
    async (requestId, answers) => {
      const ask = untracked(pendingApprovals).find((one) => one.requestId === requestId);
      const option = ask?.options.find((one) => one.label === answers[0]?.choices?.[0]);
      if (!ask || !option) return;
      await sendAction.run(() => answerTaskApproval(ask.sessionId, ask.requestId, option.optionId, answers), {
        key: "approval",
        fallbackError: tr("taskThread.messagesError"),
      });
    },
  );
  const { question: taskQuestion, activeQuestion: activeTaskQuestion } = foot;
  const dispatchThreadMessage = async (
    body: string,
    arrival: MessageArrival | undefined,
    key: "send" | "quote",
  ): Promise<boolean> => {
    const ok = await sendAction.run(
      async () => {
        const sent = await sendTaskThreadMessage(props.todoId, body, arrival);
        return sent ? { ok: true } : { ok: false, error: tr("taskThread.messagesError") };
      },
      { key, fallbackError: tr("taskThread.messagesError") },
    );
    lastFailedSend = ok ? null : { body, arrival, key };
    return ok;
  };

  const openSideChat = (question: string): Promise<boolean> =>
    sendAction.run(
      async () => {
        const opened = await openSideChatTab({ initialPrompt: question, scope });
        return opened ? { ok: true } : { ok: false, error: tr("btw.failedFallback") };
      },
      { key: "send", fallbackError: tr("btw.failedFallback") },
    );

  const sendDraft = async (mode?: MessageArrival): Promise<boolean> => {
    if (untracked(archived)) return false;
    const words = untracked(composer.text);
    const quote = untracked(quoted);
    if (!untracked(() => scopedComposer.canSend(words)) || untracked(thread).sending || sendAction.pending()) return false;
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      return managed.sendAndEmpty(async () => {
        const ok = await openSideChat(sideChat.question);
        lastFailedSend = ok ? null : { body: words, sideChat: sideChat.question, key: "send" };
        return ok;
      });
    }
    const body = withOptionalQuote(quote?.text, words);
    const workerStreamingProse = () => {
      const last = groupedOar().at(-1);
      return last?.kind === "assistant" && last?.streaming === true;
    };
    const arrival: MessageArrival | undefined = running()
      ? resolveRunningArrival({ streamingProse: workerStreamingProse(), explicitMode: mode })
      : undefined;
    scrollCtrl.onSend();
    if (quote) quoted.set(null);
    const ok = await managed.sendAndEmpty(() => dispatchThreadMessage(body, arrival, "send"));
    if (quote && shouldRestoreClearedQuote({ ok, currentQuotePresent: Boolean(untracked(quoted)) })) quoted.set(quote);
    return ok;
  };

  const retryFailedSend = async () => {
    if (untracked(thread).sending || sendAction.pending()) return;
    if (untracked(composer.text).trim().length > 0) {
      await sendDraft();
      return;
    }
    const failed = lastFailedSend;
    if (!failed) return;
    if (failed.sideChat !== undefined) {
      const ok = await openSideChat(failed.sideChat);
      if (ok) lastFailedSend = null;
      return;
    }
    scrollCtrl.onSend();
    await dispatchThreadMessage(failed.body, failed.arrival, failed.key);
  };

  const sendQuotedFollowup = async (quotedText: string, note: string): Promise<boolean> => {
    if (untracked(thread).sending || sendAction.pending()) return false;
    const body = quotedComposerBody(quotedText, note);
    const arrival: MessageArrival | undefined = running() ? "steer" : undefined;
    scrollCtrl.onSend();
    return dispatchThreadMessage(body, arrival, "quote");
  };

  let managed!: ReturnType<typeof createManagedComposer>;
  const box = createMessageBox({
    startWidth: Math.max(240, seededRightWidth - 24),
    ids: {
      bar: "task-thread-composer-bar",
      input: "task-thread-composer-input",
      buttons: "task-thread",
      attachments: `task-pending-attachments-${props.todoId}`,
    },
    shortcuts: { id: () => shortcutTargetId, kind: "task-thread" },
    scope: () => scope,
    editor: (keys) => {
      managed = createManagedComposer(
        keys.submit,
        keys.queue,
        () =>
          isOar()
            ? lastSentOarText(groupedOar(), unechoedInputs(), offlineWorkerMessages(), queuedOarInputs())
            : lastSentConversationText(visibleMessages(), offlineWorkerMessages()),
        { scope: () => scope, registerMain: false },
      );
      return managed.composer;
    },
    files: scopedComposer,
    quoted,
    selectionSource: () => selectionSource,
    question: () => (props.active !== false && !archived() ? taskQuestion() : null),
    suggestions: {
      quiet: () => activeTaskQuestion() !== null,
      pickModel: () => {},
      inTask: () => true,
      onStop: () => void stopTaskThreadRun(props.todoId),
    },
    model: () => ({
      label: taskChoice()?.label || tr("composer.selectModel"),
      chosen: Boolean(taskChoice()),
      thinkingLevels: taskMeta()?.thinkingLevels,
    }),
    hasContext: () => Boolean(taskContext()),
    placeholder: () => tr("taskThread.placeholder"),
    covered: overlayOpen,
    running,
    sending: () => thread().sending || sendAction.pending(),
    send: (mode) => sendDraft(mode),
    stop: () => stopTaskThreadRun(props.todoId),
    spoken: () =>
      latestSpokenReplyFromTranscript({
        isOar: isOar(),
        oarItems: groupedOar(),
        messages: visibleMessages(),
        extractText: (raw) => extractMessageText(visibleReply(raw)),
      }),
    writing: () =>
      latestWritingFromTranscript({
        isOar: isOar(),
        oarItems: groupedOar(),
        streamText: "",
      }),
  });
  const { composer, voice, bridge: questionBridge, width: composerWidth } = box;

  const holdStill = () => {
    scrollCtrl.onTraceHold();
    scroller.cancelFollow();
  };
  cleanup(registerTraceScrollHold(holdStill));

  const triggerEarlierLoad = (retry = false) => {
    if (!isOar() || helper()) return;
    if (!hasEarlier() || thread().earlierLoading || (!retry && Boolean(thread().earlierError))) return;
    const prevCount = untracked(() => thread().records.length);
    scrollCtrl.beginEarlierPrepend();
    void loadEarlierTaskThreadRecords(props.todoId).then((loaded) => {
      if (!loaded) {
        scrollCtrl.cancelEarlierPrepend();
        return;
      }
      const added = Math.max(0, untracked(() => thread().records.length) - prevCount);
      scrollCtrl.notifyEarlierPrepended(added);
    });
  };

  const scroller = createTranscriptScroller({
    ctrl: scrollCtrl,
    farFromLatest,
    getScrollRef: () => scrollRef,
    getReplyView: (key) => assistantViews.get(key),
    getViewportHeight: () => paneHeight(),
    scrollMeta: () => ({
      hasEarlier: isOar() && !helper() && hasEarlier(),
      earlierLoading: thread().earlierLoading,
      earlierError: Boolean(thread().earlierError),
      running: running(),
    }),
    onAutoLoad: () => triggerEarlierLoad(false),
    onCancelFollow: () => {
      if (!untracked(initialBottomSettled)) initialBottomSettled.set(true);
    },
  });

  effect(() => {
    const view = helper();
    const nextMode = view ? "top-of-reply" : "bottom";
    if (scrollCtrl.mode() !== nextMode) {
      scrollCtrl.setMode(nextMode);
    }
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevHasItems = false;
      clearTimeout(initialSettleTimer);
      assistantViews.clear();
      scrollCtrl.reset({ pinned: true, held: false });
      if (untracked(farFromLatest)) queueMicrotask(() => farFromLatest.set(false));
    }
    let latestAssistantKey: string | null = null;
    let hasItems = false;
    if (view) {
      const items = projectConversationTimeline({ mode: "worker", records: view.records, active: view.session.status === "active" }).items;
      hasItems = items.length > 0;
      latestAssistantKey = latestTurnReplyKey(items, false);
    } else if (isOar()) {
      const items = groupedOar();
      hasItems = items.length > 0 || unechoedInputs().length > 0;
      latestAssistantKey = latestTurnReplyKey(items, unechoedInputs().length > 0);
    } else {
      const list = visibleMessages();
      hasItems = list.length > 0;
      latestAssistantKey = latestTurnReplyKey(
        list.map((m) => ({ kind: m.role, key: m.id })),
        false,
      );
    }
    const isInitialArrival = !prevHasItems && hasItems;
    prevHasItems = hasItems;
    if (!hasItems && !thread().recordsLoading && !thread().messagesLoading) {
      queueMicrotask(() => { if (!untracked(initialBottomSettled)) initialBottomSettled.set(true); });
    }
    if (nextMode === "bottom" && isInitialArrival) {
      scroller.syncReplyFollow({ latestReplyKey: latestAssistantKey, hasItems, settleMs: 700, delayMs: 0 });
      queueMicrotask(() => scroller.followBottom(false));
      clearTimeout(initialSettleTimer);
      initialSettleTimer = setTimeout(() => initialBottomSettled.set(true), 220);
      return;
    }
    scroller.syncReplyFollow({ latestReplyKey: latestAssistantKey, hasItems, settleMs: 700 });
  });

  cleanup(scroller.dispose);

  const taskChoice = () => taskModelChoiceOf(props.todoId);
  const taskContext = () => taskContextOf(props.todoId);
  const taskMeta = () => modelMetaOf(taskChoice());
  const transcriptQuote = createTranscriptQuote(() => selectionSource, box.quote, () => void pane.refresh());

  return (
    <TranscriptQuoteContext.Provider value={transcriptQuote}>
      <View
        testID={`task-thread-tab-${props.todoId}`}
        ref={(ref) => {
          pane.setRef(ref);
        }}
        focusable
        onFocus={() => markActiveShortcutTarget(shortcutTargetId)}
        onTouchStartCapture={() => markActiveShortcutTarget(shortcutTargetId)}
        onFileDragEnter={scopedComposer.onFileDragEnter}
        onFileDragLeave={scopedComposer.onFileDragLeave}
        onFileDrop={box.onFileDrop}
        onLayout={(e) => {
          const w = Math.round(e.bounds.size.width);
          const h = Math.round(e.bounds.size.height);
          pane.onLayout(w);
          if (h > 0 && untracked(paneHeight) !== h) paneHeight.set(h);
          scrollCtrl.noteViewportHeight(h);
        }}
        class="flex-1"
      >
        <If when={!todo()}>
          <TopBarScroll surface="panel" contentClass="grow px-4 pt-4 pb-6">
            <EmptyState title={tr("taskThread.notFoundTitle")} detail={tr("taskThread.notFoundDetail")} />
          </TopBarScroll>
        </If>

        <If when={todo()}>
          {(t) => (
            <>
              <TranscriptList
                testID={`task-thread-scroll-${props.todoId}`}
                surface="panel"
                foot={helper() ? undefined : composerHeight()}
                scrollRef={(ref) => {
                  scrollRef = ref;
                }}
                scroller={scroller}
                contentClass={`grow px-4 pb-4 gap-4 ${TEXT_SELECTION_CLASS}`}
                contentStyle={{ paddingTop: 24 }}
                spacerHeight={Math.max(0, composerHeight() - 8)}
              >
                <ConversationSurface
                  surface="drawer"
                  mode={() => (helper() || isOar() ? "worker" : "chief")}
                  worker={{
                    todo,
                    groupedOar,
                    taskOrigin,
                    checkoutBranch,
                    unechoedInputs,
                    queuedOarInputs,
                    offlineWorkerMessages,
                    artifacts: () => thread().artifacts,
                    taskReplies,
                    drawnPages: taskDrawnPages,
                    taskAccount,
                    taskRequest,
                    recordsLoading: () => !helper() && isOar() && thread().recordsLoading,
                    recordsError: () => (!helper() && isOar() ? thread().recordsError : null),
                    rawRecords: () => thread().records,
                    onReload: () => void reloadTaskThread(props.todoId),
                    hasEarlier: () => !helper() && isOar() && hasEarlier(),
                    earlierLoading: () => !helper() && isOar() && thread().earlierLoading,
                    earlierError: () => (!helper() && isOar() ? thread().earlierError : null),
                    onRetryEarlier: () => triggerEarlierLoad(true),
                    onAssistantView: (key, view) => {
                      if (view) assistantViews.set(key, view);
                      else assistantViews.delete(key);
                    },
                    helperShown: () => Boolean(helper()),
                    helperNode: () => (
                      <HelperTrace
                        todo={todo}
                        onAssistantView={(key, view) => {
                          if (view) assistantViews.set(key, view);
                          else assistantViews.delete(key);
                        }}
                      />
                    ),
                    handoffNode: () => <MachineHandoffBanner todo={todo} />,
                    onSendQueued: (q) => void sendQueuedTaskThreadInput(props.todoId, q),
                    onWithdrawQueued: (id) => void withdrawQueuedTaskThreadInput(props.todoId, id),
                  }}
                  beforeLog={{
                    show: () => !helper() && showBeforeLog(),
                    request: taskRequest,
                    origin: taskOrigin,
                    todo,
                  }}
                  legacySlot={
                    <If when={!helper() && !isOar() && Boolean(t().latestBuildId)}>
                      <LegacyTaskMessagesBody
                        messages={visibleMessages}
                        loading={() => thread().messagesLoading}
                        error={() => thread().messagesError}
                        onRetry={() => void reloadTaskThread(props.todoId)}
                        firstUserIdx={firstUserIdx}
                        taskOrigin={taskOrigin}
                        drawnPages={taskDrawnPages}
                        onAssistantView={(key, el) => {
                          if (el) assistantViews.set(key, el);
                          else assistantViews.delete(key);
                        }}
                      />
                    </If>
                  }
                />
              </TranscriptList>

              <If when={!helper()}>
                <If when={!archived() && !evalReadOnly()}>
                <SelectionCommentOverlay
                  testID="task-thread-selection-comment"
                  source={selectionSource}
                  area={pane.area()}
                  busy={() => thread().sending}
                  onSend={sendQuotedFollowup}
                />
                <ComposerSuggestionPanel
                  suggestions={box.suggestions!}
                  width="max-w-full"
                  bottom={composerHeight() + 14}
                  room={paneHeight()}
                />
                </If>
                <SubDialogComposerDock
                  farFromLatest={() => initialBottomSettled() && farFromLatest()}
                  composerHeight={composerHeight}
                  composerWidth={composerWidth}
                  onJumpToLatest={scroller.jumpToLatest}
                  voice={voice}
                  withBottomPadding
                >
                  <If when={archived() ? null : taskQuestion()}>
                    {(session) => (
                      <Reveal open>
                        <View class="pb-2" style={evalReadOnly() ? { pointerEvents: "none" } : undefined}>
                          <QuestionPanel
                            session={session()}
                            live={props.active !== false && activeTaskQuestion() !== null && questionBridge.editingQuestion()}
                            composerFocused={questionBridge.editorFocused()}
                            chatHasDraft={questionBridge.chatHasDraft()}
                            hasQuestionDraft={questionBridge.hasQuestionDraft()}
                            inTaskView
                            shortcutTargetKind="task-thread"
                            queuedCount={foot.questionsBehind()}
                            onReturnToOptions={questionBridge.blurEditor}
                            onActivateQuestionMode={questionBridge.activateQuestionMode}
                            onToggleCollapse={questionBridge.toggleMode}
                          />
                        </View>
                      </Reveal>
                    )}
                  </If>
                  <InlineErrorSlot
                    testID="task-thread-send-error"
                    compact
                    class="mb-1.5"
                    message={sendAction.error()}
                    onRetry={() => void retryFailedSend()}
                    onDismiss={() => {
                      lastFailedSend = null;
                      sendAction.clearError();
                    }}
                  />
                  <If when={!evalReadOnly()}>
                  <View class="relative">
                    <View style={archived() ? { opacity: 0.42, pointerEvents: "none" } : undefined}>
                      <MessageBox
                        box={box}
                        leading={
                          <ComposerPlusMenu
                            quiet={false}
                            popupWidth={composerWidth()}
                            composer={box.bar}
                            popoverTestID="task-thread-plus-popover"
                            triggerTestID="task-thread-menu-btn"
                            onPickFiles={scopedComposer.pickFiles}
                            onPickImages={scopedComposer.pickImages}
                            extraActions={() => {
                              const current = todo();
                              if (!current) return [];
                              return [
                                {
                                  id: "open-details",
                                  label: tr("ui.taskMenu.openDetails"),
                                  icon: "external-link",
                                  run: () =>
                                    selectView({
                                      kind: "worker",
                                      todoId: current.id,
                                      projectId: current.projectId ?? null,
                                    }),
                                },
                              ];
                            }}
                          />
                        }
                        controls={
                          <>
                            <TaskModelPicker todoId={props.todoId} notice={() => limitSignIn(taskAccount())} />
                            <If when={taskContext()}>
                              {(context) => (
                                <ContextRing
                                  context={context()}
                                  zoom={appZoom()}
                                  cacheKey={todo()?.oarSessionId ?? props.todoId}
                                  loadBreakdown={() => {
                                    const host = hostConfig();
                                    const sid = todo()?.oarSessionId;
                                    if (!host || !sid) return Promise.resolve(null);
                                    return fetchOarContextBreakdown(host, sid);
                                  }}
                                />
                              )}
                            </If>
                          </>
                        }
                      />
                    </View>
                    <If when={archived()}>
                      <View
                        testID="task-archived-overlay"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          right: 0,
                          bottom: 0,
                          borderRadius: 20,
                          borderCurve: "continuous",
                          overflow: "hidden",
                        }}
                        class="flex-row items-center justify-between gap-3 border border-foreground/[0.12] bg-panel/80 px-4 py-3"
                      >
                        <GlassFill corner={20} frosted />
                        <Text class="flex-1 min-w-0 text-[13px] font-medium text-foreground/85" style={{ numberOfLines: 2 }}>
                          {tr("taskThread.archivedReadOnly")}
                        </Text>
                        <MacButton
                          testID="task-archived-restore-btn"
                          variant="primary"
                          label={tr("taskThread.restoreTask")}
                          onPress={() => void runTodoAction(props.todoId, "unarchive")}
                        />
                      </View>
                    </If>
                  </View>
                  </If>
                </SubDialogComposerDock>
              </If>
              <If when={Boolean(helper())}>
                <LatestButton shown={farFromLatest()} bottom={20} onPress={scroller.jumpToLatest} />
              </If>
            </>
          )}
        </If>
        <FileDropOverlay active={scopedComposer.fileDropActive()} />
      </View>
    </TranscriptQuoteContext.Provider>
  );
}
