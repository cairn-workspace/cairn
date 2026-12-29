import { MenuButton } from "../ui/menu-button";
import {
  cleanup,
  computed,
  effect,
  type ScrollRef,
  signal,
  Storage,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import type { MessageArrival } from "../api/types";
import { parseSideChatCommand } from "../lib/btw-command";
import { ComposerDraftManager } from "../lib/composer-drafts";
import { composerNeedsTwoRows } from "../lib/composer-layout";
import {
  composerBottomControlsWidth,
  quotedComposerBody,
  shouldClearPersistedDraft,
  shouldRestoreClearedQuote,
  shouldRestoreDraftText,
  withOptionalQuote,
} from "../lib/composer-shared-behavior";
import { lastSentConversationText, lastSentOarText } from "../lib/composer-recall";
import { defaultEffortFor, extractMessageText, isPureSystemNoise, phaseTone } from "../lib/format";
import { mentionsAsText } from "../lib/mentions";
import { isGroupedUserPair, shouldShowChiefTimeDivider } from "../lib/message-grouping";
import { markActiveShortcutTarget, registerShortcutTarget } from "../lib/window-shortcuts";
import { answerFor, pendingQuestionsForTask, sameQuestionCard } from "../lib/pending-question";
import { approvalCard } from "../lib/approval";
import { drawnPagesOf } from "../lib/message-attachments";
import { t as tr } from "../i18n";
import { resolveTaskAccountState } from "../lib/task-account";
import { preparingLabel } from "../lib/task-standing";
import { registerTraceScrollHold } from "../lib/trace-scroll-hold";
import {
  createTranscriptScrollState,
  latestTurnReplyKey,
} from "../lib/transcript-follow";
import {
  createSelectionHandlers,
  createSubTranscriptScroller,
  usePaneArea,
} from "../lib/transcript-pane";
import { TranscriptQuoteContext } from "../lib/transcript-quote";
import { createScopedComposer } from "../lib/use-scoped-composer";
import { createVoiceInput } from "../lib/voice-input";
import {
  extractMessageWorkSteps,
  groupOarRecords,
  taskCheckoutBranch,
  messageDuration,
  visibleReply,
} from "../lib/work-trace";
import {
  allTodos,
  answerQuestion,
  answerTaskApproval,
  bootstrapData,
  dismissQuestion,
  ensureTodoDetail,
  traceLocale,
  hostConfig,
  loadTaskModel,
  mediaViewer,
  messages,
  modelMetaOf,
  onboardingOpen,
  searchOpen,
  selectionQuote,
  settingsOpen,
  loadEarlierTaskThreadRecords,
  openSideChatTab,
  reloadTaskThread,
  sendQueuedTaskThreadInput,
  sendTaskThreadMessage,
  serverAccountHost,
  settledQuestions,
  showToast,
  stopTaskThreadRun,
  taskModelChoiceOf,
  outboxForWorker,
  retryOfflineMessage,
  withdrawOfflineMessage,
  withdrawQueuedTaskThreadInput,
  taskAttachmentScope,
  taskThreadOf,
} from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { Icon } from "../ui/icons";
import { SkeletonMessages } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { NoticeCard } from "../ui/notice-card";
import { EmptyState } from "../ui/search-field";
import { Reveal } from "../ui/reveal";
import { taskMenuItems } from "../ui/task-menu";
import { TopBarScroll } from "../ui/top-bar";
import { TEXT_SELECTION_CLASS } from "../ui/surface-tokens";
import { TimeDivider } from "../ui/time-divider";
import {
  ComposerQuoteChip,
  SelectionCommentOverlay,
  TaskModelPicker,
} from "./ConversationComposer";
import { AssistantReply } from "./ConversationMessageParts";
import { OarTranscript } from "./ConversationOarTranscript";
import { SubDialogComposerDock } from "./TranscriptOverlays";
import { UserBubble } from "./MessageAttachments";
import { createQuestionSession, QuestionActions, QuestionPanel, type QuestionSession } from "./QuestionPanel";
import { ComposerSuggestionPanel, createComposerSuggestions } from "./ComposerSuggestions";
import { FileDropOverlay } from "./FileDropOverlay";
import { PendingAttachments } from "./MessageAttachments";
import { SharedComposerShell } from "./SharedComposerShell";
import { limitSignIn } from "./TaskLimitNotice";
import {
  TaskThreadHandoffBanner,
  TaskThreadHelperTrace,
} from "./TaskThreadBanners";
import { taskOriginConversation } from "../lib/task-origin";
import { TaskBeforeLogSection, coordinatorOriginProps } from "./TaskOriginLink";
import { WorkTraceDisclosure } from "./WorkTrace";

export function TaskThreadTab(props: { todoId: string; active?: boolean }) {
  const todo = computed(() => allTodos().find((t) => t.id === props.todoId));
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
  const running = () => Boolean(todo()?.oarSessionId) && phaseTone(todo()?.phase) === "running";
  const groupedOar = computed(() => groupOarRecords(thread().records, running()));
  const checkoutBranch = computed(() => taskCheckoutBranch(thread().records));
  const taskOrigin = computed(() => taskOriginConversation(todo(), bootstrapData(), traceLocale()));
  const unechoedInputs = computed(() =>
    thread().pendingInputs.filter((p) => p.sessionId === todo()?.oarSessionId),
  );
  const offlineWorkerMessages = computed(() => outboxForWorker(hostConfig(), props.todoId));
  const queuedOarInputs = computed(() => {
    const sid = todo()?.oarSessionId;
    const session = thread().session;
    return sid && session?.id === sid ? (session.queuedInputs ?? []) : [];
  });
  const hasEarlier = computed(() => (thread().records[0]?.globalSeq ?? 1) > 1);
  const visibleMessages = computed(() => thread().messages.filter((m) => !isPureSystemNoise(m)));
  const firstUserIdx = computed(() => visibleMessages().findIndex((m) => m.role === "user"));
  const taskReplies = computed(() =>
    isOar()
      ? groupedOar().flatMap((item) => (item.kind === "assistant" ? [item.text] : []))
      : visibleMessages().flatMap((m) => (m.role === "assistant" ? [extractMessageText(visibleReply(m.content))] : [])),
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
  const pane = usePaneArea(336);
  const composerWidth = signal(312);
  const paneHeight = signal(640);
  const attachmentScope = () => taskAttachmentScope(props.todoId);
  const scopedComposer = createScopedComposer({ scope: attachmentScope });
  const composerHeight = signal(72);
  const quoted = signal<{ msgId: string; text: string } | null>(null);
  const farFromLatest = signal(false);
  let scrollRef: ScrollRef | undefined;
  let prevHelperId: string | undefined;
  let replyAnchorTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const assistantViews = new Map<string, ViewRef>();
  const scrollCtrl = createTranscriptScrollState("bottom");

  const scope = `todo:${props.todoId}`;
  let sendingWords: string | null = null;
  const draftManager = new ComposerDraftManager({
    storage: Storage,
    transport: () => {
      const host = hostConfig();
      const teamId = bootstrapData()?.teamId;
      if (!host || !teamId) return null;
      return {
        load: (s) => fetchComposerDraft(host, teamId, s),
        save: (s, content) => saveComposerDraft(host, teamId, s, content),
      };
    },
    onDraft: (s, content) => {
      if (s !== scope) return;
      const shown = sendingWords !== null && content === sendingWords ? "" : content;
      if (untracked(composer.text) === shown) return;
      composer.setText(shown);
    },
  });
  cleanup(() => draftManager.dispose());

  const pendingApprovals = computed(() =>
    helper()
      ? []
      : groupedOar().flatMap((row) =>
          row.approval && !row.approval.answered && !settledQuestions().has(row.approval.requestId)
            ? [row.approval]
            : [],
        ),
  );
  const askedApproval = computed(() => pendingApprovals().at(-1) ?? null, {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const liveTaskApprovalCard = computed(
    () => {
      const ask = askedApproval();
      return ask ? approvalCard(ask, tr("approval.title")) : null;
    },
    { equals: sameQuestionCard },
  );
  const pendingTaskQueue = computed(() => {
    const current = todo();
    if (helper() || !current) return [];
    return pendingQuestionsForTask({
      todo: current,
      messages: messages(),
      bootstrap: bootstrapData(),
      settled: settledQuestions(),
    });
  });
  const pendingTaskCard = computed(() => pendingTaskQueue()[0] ?? null, {
    equals: (a, b) => a?.card.requestId === b?.card.requestId && a?.threadId === b?.threadId,
  });
  const livePendingTaskCard = computed(() => pendingTaskQueue()[0]?.card ?? null, {
    equals: sameQuestionCard,
  });
  const taskQueuedCount = () => {
    const ask = askedApproval();
    if (ask) {
      const seen = new Set<string>([ask.requestId]);
      for (const one of pendingApprovals()) seen.add(one.requestId);
      for (const item of pendingTaskQueue()) seen.add(item.card.requestId);
      return Math.max(0, seen.size - 1);
    }
    return Math.max(0, pendingTaskQueue().length - 1);
  };
  const taskQuestion = computed<QuestionSession | null>(() => {
    const ask = askedApproval();
    if (ask) {
      const initial = untracked(liveTaskApprovalCard) ?? approvalCard(ask, tr("approval.title"));
      const readCard = () => {
        const cur = liveTaskApprovalCard();
        return cur && cur.requestId === ask.requestId ? cur : initial;
      };
      return createQuestionSession(readCard, async (answers) => {
        const latest = untracked(askedApproval);
        if (!latest || latest.requestId !== ask.requestId) return;
        const option = latest.options.find((one) => one.label === answers[0]?.choices?.[0]);
        if (option) await answerTaskApproval(latest.sessionId, latest.requestId, option.optionId, answers);
      });
    }
    const pending = pendingTaskCard();
    if (!pending) return null;
    const readCard = () => {
      const cur = livePendingTaskCard();
      return cur && cur.requestId === pending.card.requestId ? cur : pending.card;
    };
    return createQuestionSession(
      readCard,
      (answers) => answerQuestion(pending.card.requestId, answers, pending.threadId),
      () => dismissQuestion(pending.card.requestId, pending.threadId),
      { onStartRevise: () => composer.editor.focus(), readDraft: () => untracked(composer.text) },
    );
  });
  const activeTaskQuestion = () => {
    const session = taskQuestion();
    return session && !session.collapsed() ? session : null;
  };
  let prevTaskQuestionId: string | null = null;
  let prevTaskCollapsed = false;
  effect(() => {
    const q = taskQuestion();
    const id = q?.card.requestId ?? null;
    const isCollapsed = q?.collapsed() ?? false;
    const justCollapsed = id !== null && id === prevTaskQuestionId && !prevTaskCollapsed && isCollapsed;
    prevTaskQuestionId = id;
    prevTaskCollapsed = isCollapsed;
    if (justCollapsed) focusTaskComposer();
  });
  const answerTaskQuestion = (session: QuestionSession) => {
    if (session.submit(untracked(composer.text))) {
      composer.setText("");
      void draftManager.clear(scope);
    }
  };

  const sendDraft = async (mode?: MessageArrival) => {
    const waiting = untracked(activeTaskQuestion);
    if (waiting) {
      answerTaskQuestion(waiting);
      return;
    }
    const words = untracked(composer.text);
    const quote = untracked(quoted);
    if (!untracked(() => scopedComposer.canSend(words)) || untracked(thread).sending) return;
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      sendingWords = words;
      composer.setText("");
      const ok = await openSideChatTab({ initialPrompt: sideChat.question, scope });
      sendingWords = null;
      const afterSend = { ok, currentText: untracked(composer.text) };
      if (shouldClearPersistedDraft(afterSend)) void draftManager.clear(scope);
      else if (shouldRestoreDraftText(afterSend)) {
        composer.setText(words);
        draftManager.edit(scope, words);
      }
      return;
    }
    const body = withOptionalQuote(quote?.text, words);
    const arrival: MessageArrival | undefined = running() ? (mode ?? "steer") : undefined;
    scrollCtrl.onSend();
    if (quote) quoted.set(null);
    sendingWords = words;
    composer.setText("");
    const ok = await sendTaskThreadMessage(props.todoId, body, arrival);
    sendingWords = null;
    const afterSend = { ok, currentText: untracked(composer.text) };
    if (shouldClearPersistedDraft(afterSend)) {
      void draftManager.clear(scope);
    } else if (shouldRestoreDraftText(afterSend)) {
      composer.setText(words);
      draftManager.edit(scope, words);
      if (quote && shouldRestoreClearedQuote({ ok, currentQuotePresent: Boolean(untracked(quoted)) })) {
        quoted.set(quote);
      }
    }
  };

  const sendQuotedFollowup = async (quotedText: string, note: string): Promise<boolean> => {
    const body = quotedComposerBody(quotedText, note);
    const arrival: MessageArrival | undefined = running() ? "steer" : undefined;
    scrollCtrl.onSend();
    return sendTaskThreadMessage(props.todoId, body, arrival);
  };

  const composer = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    (next) => {
      if (next === "" && sendingWords !== null) return;
      draftManager.edit(scope, next);
    },
    () => {
      if (!untracked(voice.active)) void sendDraft("queue");
    },
    () => {
      const last = untracked(() =>
        isOar()
          ? lastSentOarText(groupedOar(), unechoedInputs(), offlineWorkerMessages(), queuedOarInputs())
          : lastSentConversationText(visibleMessages(), offlineWorkerMessages()),
      );
      if (!last) return;
      composer.setText(last);
      draftManager.edit(scope, last);
    },
  );

  const suggestions = createComposerSuggestions(composer.editor, {
    running,
    quiet: () => activeTaskQuestion() !== null,
    pickModel: () => {},
    inTask: () => true,
    attachmentScope,
    onStop: () => void stopTaskThreadRun(props.todoId),
  });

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
              label: tr("convPane.openSettings"),
              testID: "task-thread-voice-open-settings",
              onPress: () => void openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);

  effect(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    void host;
    void teamId;
    untracked(() => void draftManager.activate(scope));
  });

  const holdStill = () => {
    scrollCtrl.onTraceHold();
    clearTimeout(replyAnchorTimer);
    clearTimeout(followTimer);
    clearTimeout(settleTimer);
  };
  cleanup(registerTraceScrollHold(holdStill));

  const triggerEarlierLoad = (retry = false) => {
    if (!isOar() || helper()) return;
    if (!hasEarlier() || thread().earlierLoading || (!retry && Boolean(thread().earlierError))) return;
    scrollCtrl.beginEarlierPrepend();
    void loadEarlierTaskThreadRecords(props.todoId).then((loaded) => {
      if (!loaded) scrollCtrl.cancelEarlierPrepend();
    });
  };

  const scroller = createSubTranscriptScroller({
    ctrl: scrollCtrl,
    farFromLatest,
    getScrollRef: () => scrollRef,
    getReplyView: (key) => assistantViews.get(key),
    scrollMeta: () => ({
      hasEarlier: isOar() && !helper() && hasEarlier(),
      earlierLoading: thread().earlierLoading,
      earlierError: Boolean(thread().earlierError),
      running: running(),
    }),
    onAutoLoad: () => triggerEarlierLoad(false),
    onCancelFollow: () => {
      clearTimeout(replyAnchorTimer);
      clearTimeout(followTimer);
      clearTimeout(settleTimer);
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
      assistantViews.clear();
      scrollCtrl.reset({ pinned: true, held: false });
      if (untracked(farFromLatest)) queueMicrotask(() => farFromLatest.set(false));
    }
    let latestAssistantKey: string | null = null;
    let hasItems = false;
    if (view) {
      const items = groupOarRecords(view.records, view.session.status === "active");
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
    const { shouldAnchorReplyTop } = scrollCtrl.onReplyKey(latestAssistantKey);
    if (shouldAnchorReplyTop && latestAssistantKey) {
      clearTimeout(replyAnchorTimer);
      replyAnchorTimer = setTimeout(() => void scroller.anchorReplyTop(latestAssistantKey!), 60);
    } else if (
      (scrollCtrl.mode() === "bottom" || !latestAssistantKey) &&
      hasItems &&
      scrollCtrl.snapshot().pinned &&
      !scrollCtrl.snapshot().held &&
      !scrollCtrl.snapshot().userDragging
    ) {
      scrollCtrl.beginSettling();
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => scrollCtrl.clearSettling(), 700);
      clearTimeout(followTimer);
      followTimer = setTimeout(() => {
        const snap = scrollCtrl.snapshot();
        if (snap.pinned && !snap.held && !snap.userDragging) {
          scrollCtrl.noteProgrammaticScrollToEnd();
          scrollRef?.scrollToEnd({ animated: false });
        }
      }, 60);
    }
  });

  cleanup(() => {
    clearTimeout(replyAnchorTimer);
    clearTimeout(followTimer);
    clearTimeout(settleTimer);
  });

  const taskChoice = () => taskModelChoiceOf(props.todoId);
  const taskMeta = () => modelMetaOf(taskChoice());
  const taskPlaceholder = () =>
    voice.active()
      ? tr("convPane.placeholderListening")
      : activeTaskQuestion()?.reviseLabel()
        ? tr("convPane.placeholderRevise")
        : activeTaskQuestion()
          ? askedApproval()
            ? tr("approval.placeholder")
            : tr("convPane.placeholderQuestionOptions")
          : tr("taskThread.placeholder");
  const composerSingleRow = () =>
    !composerNeedsTwoRows({
      draft: mentionsAsText(composer.text()),
      placeholder: taskPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: false,
        hasVoiceButton: voice.available(),
        question: activeTaskQuestion(),
        modelLabel: taskChoice()?.label || tr("composer.selectModel"),
        hasModelChoice: Boolean(taskChoice()),
        thinkingLevel:
          taskChoice()?.thinkingLevel ??
          defaultEffortFor(taskMeta()?.thinkingLevels, taskMeta()?.thinkingDefault),
      }),
      attachments: scopedComposer.attachmentsCount() + (quoted() ? 1 : 0),
      voiceActive: voice.active(),
    });

  const canSend = () => scopedComposer.canSend(composer.text());
  const ownSelection = () => (selectionQuote()?.source === selectionSource ? selectionQuote() : null);
  const overlayOpen = () => Boolean(props.active === false || settingsOpen() || searchOpen() || mediaViewer() || onboardingOpen() || helper());
  const focusTaskComposer = () => {
    if (!helper()) composer.editor.focus();
  };
  const appendTaskComposer = (text: string) => {
    if (!text) return;
    composer.setText(`${composer.text()}${text}`);
    composer.editor.focus();
  };
  const handleQuote = (snippet: { msgId: string; text: string }) => {
    quoted.set(snippet);
    focusTaskComposer();
  };
  const selectionHandlers = createSelectionHandlers(
    () => selectionSource,
    (text) => handleQuote({ msgId: "menu", text }),
    () => void pane.refresh(),
  );

  const shortcutTargetId = `task-thread:${props.todoId}`;
  cleanup(
    registerShortcutTarget({
      id: shortcutTargetId,
      kind: "task-thread",
      isOverlayOpen: overlayOpen,
      hasTextSelection: () => selectionQuote()?.source === selectionSource,
      clearTextSelection: () => {
        if (selectionQuote()?.source === selectionSource) selectionQuote.set(null);
      },
      isComposerFocused: () => composer.editor.isFocused,
      focusComposer: focusTaskComposer,
      appendText: appendTaskComposer,
      activeQuestion: () => {
        if (props.active === false) return null;
        const session = activeTaskQuestion();
        if (!session) return null;
        const prompt = session.card.questions[session.step()]!;
        const typed = composer.text();
        const canSubmit = Boolean(
          session.reviseLabel() !== null ||
            answerFor(prompt, { typed, checked: session.checked(), highlighted: session.highlighted() }),
        );
        return {
          busy: session.busy(),
          typing: typed.trim().length > 0,
          canDismiss: session.canDismiss() || session.reviseLabel() !== null,
          canSubmit,
          optionCount: prompt.options.length,
          answer: () => answerTaskQuestion(session),
          dismiss: () => session.dismiss(),
          move: (by) => {
            composer.editor.blur();
            session.move(by);
          },
          pick: (idx) => {
            composer.editor.blur();
            session.pick(idx);
          },
        };
      },
    }),
  );

  return (
    <TranscriptQuoteContext.Provider value={{ onQuote: handleQuote }}>
      <View
        testID={`task-thread-tab-${props.todoId}`}
        ref={(ref) => {
          pane.setRef(ref);
        }}
        focusable
        onFocus={() => markActiveShortcutTarget(shortcutTargetId)}
        onFileDragEnter={scopedComposer.onFileDragEnter}
        onFileDragLeave={scopedComposer.onFileDragLeave}
        onFileDrop={scopedComposer.onFileDrop}
        onLayout={(e) => {
          pane.onLayout(e.bounds.size.width);
          if (untracked(paneHeight) !== e.bounds.size.height) paneHeight.set(e.bounds.size.height);
          scrollCtrl.noteViewportHeight(e.bounds.size.height);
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
              <TopBarScroll
                testID={`task-thread-scroll-${props.todoId}`}
                surface="panel"
                foot={helper() ? undefined : composerHeight()}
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
                <If when={helper() || isOar()}>
                  <OarTranscript
                    todo={todo}
                    groupedOar={groupedOar}
                    taskOrigin={taskOrigin}
                    checkoutBranch={checkoutBranch}
                    unechoedInputs={unechoedInputs}
                    queuedOarInputs={queuedOarInputs}
                    offlineWorkerMessages={offlineWorkerMessages}
                    artifacts={() => thread().artifacts}
                    taskReplies={taskReplies}
                    drawnPages={taskDrawnPages}
                    taskAccount={taskAccount}
                    taskRequest={taskRequest}
                    recordsLoading={() => !helper() && isOar() && thread().recordsLoading}
                    recordsError={() => (!helper() && isOar() ? thread().recordsError : null)}
                    onReload={() => void reloadTaskThread(props.todoId)}
                    earlierLoading={() => !helper() && isOar() && thread().earlierLoading}
                    earlierError={() => (!helper() && isOar() ? thread().earlierError : null)}
                    onRetryEarlier={() => triggerEarlierLoad(true)}
                    selectionSource={selectionSource}
                    onQuoteSelection={(text) => handleQuote({ msgId: "menu", text })}
                    onSelectionRefresh={() => void pane.refresh()}
                    onAssistantView={(key, view) => {
                      if (view) assistantViews.set(key, view);
                      else assistantViews.delete(key);
                    }}
                    helperShown={() => Boolean(helper())}
                    helperNode={
                      <TaskThreadHelperTrace
                        todoId={props.todoId}
                        onAssistantView={(key, view) => {
                          if (view) assistantViews.set(key, view);
                          else assistantViews.delete(key);
                        }}
                      />
                    }
                    handoffNode={<TaskThreadHandoffBanner todoId={props.todoId} todo={todo} />}
                    onSendQueued={(q) => void sendQueuedTaskThreadInput(props.todoId, q)}
                    onWithdrawQueued={(id) => void withdrawQueuedTaskThreadInput(props.todoId, id)}
                  />
                </If>

                <If when={!helper() && showBeforeLog()}>
                  <TaskBeforeLogSection
                    show={() => !helper() && showBeforeLog()}
                    request={taskRequest}
                    origin={taskOrigin}
                    todo={todo}
                  />
                </If>

                <If when={!helper() && !isOar() && Boolean(t().latestBuildId)}>
                  <If when={thread().messagesLoading}>
                    <SkeletonMessages label={tr("taskThread.loadingMessages")} />
                  </If>
                  <If when={thread().messagesError}>
                    <NoticeCard
                      tone="error"
                      title={tr("taskThread.messagesError")}
                      detail={thread().messagesError ?? undefined}
                      action={{
                        testID: "task-thread-retry",
                        label: tr("taskThread.retry"),
                        onPress: () => void reloadTaskThread(props.todoId),
                      }}
                    />
                  </If>
                  <View
                    selectable
                    onSelectionChange={selectionHandlers.onSelectionChange}
                    selectionMenu={selectionHandlers.selectionMenu}
                    class="gap-0"
                  >
                    <Each of={visibleMessages()} key={(m) => m.id}>
                      {(msg, idx) => {
                        const isUser = () => msg().role === "user";
                        const isCoordMsg = () => {
                          if (!isUser()) return false;
                          const origin = msg().origin;
                          if (origin === "synthetic" || origin === "task-prompt" || origin === "coordinator") {
                            return true;
                          }
                          if (origin === "user") return false;
                          return idx() === firstUserIdx() && taskOrigin() !== null;
                        };
                        const text = computed(() => extractMessageText(isUser() ? msg().content : visibleReply(msg().content)));
                        const workSteps = computed(() => extractMessageWorkSteps(msg()));
                        const prevMsg = () => visibleMessages()[idx() - 1];
                        const nextMsg = () => visibleMessages()[idx() + 1];
                        const showDivider = () => {
                          const prev = prevMsg();
                          return shouldShowChiefTimeDivider(
                            prev ? { role: prev.role, at: prev.createdAt } : null,
                            { role: msg().role, at: msg().createdAt },
                          );
                        };
                        const groupedPrev = () =>
                          isGroupedUserPair(
                            prevMsg() ? { role: prevMsg()!.role, at: prevMsg()!.createdAt } : null,
                            { role: msg().role, at: msg().createdAt },
                          );
                        const groupedNext = () =>
                          isGroupedUserPair(
                            { role: msg().role, at: msg().createdAt },
                            nextMsg() ? { role: nextMsg()!.role, at: nextMsg()!.createdAt } : null,
                          );
                        return (
                          <View
                            ref={(el) => {
                              if (!isUser()) {
                                if (el) assistantViews.set(msg().id, el);
                                else assistantViews.delete(msg().id);
                              }
                            }}
                            class={`${isUser() ? "items-end" : "items-start gap-2"} ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"}`}
                          >
                            <If when={showDivider()}>
                              <TimeDivider at={msg().createdAt} />
                            </If>
                            <If when={isUser()}>
                              <UserBubble
                                text={text()}
                                at={msg().createdAt}
                                findKey={msg().id}
                                origin={
                                  isCoordMsg()
                                    ? coordinatorOriginProps(taskOrigin(), {
                                        isFirst: idx() === firstUserIdx(),
                                      })
                                    : null
                                }
                                groupedPrev={groupedPrev()}
                                groupedNext={groupedNext()}
                                hideFooter={groupedNext() && !isCoordMsg()}
                              />
                            </If>
                            <If when={!isUser() && workSteps().length > 0}>
                              <WorkTraceDisclosure
                                testID="task-thread-work-group"
                                steps={workSteps()}
                                durationMs={messageDuration(msg().content)}
                              />
                            </If>
                            <If when={!isUser() && text().length > 0}>
                              <AssistantReply
                                text={text()}
                                msgId={msg().id}
                                at={msg().createdAt}
                                drawnPages={taskDrawnPages()}
                              />
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>

                <View
                  onLayout={(e) => {
                    scroller.onSpacerLayout(e.bounds.origin.y + e.bounds.size.height);
                  }}
                  style={{ height: Math.max(0, composerHeight() - 8) }}
                />
              </TopBarScroll>

              <If when={!helper()}>
                <SelectionCommentOverlay
                  testID="task-thread-selection-comment"
                  source={selectionSource}
                  area={pane.area()}
                  busy={() => thread().sending}
                  onSend={sendQuotedFollowup}
                />
                <ComposerSuggestionPanel
                  suggestions={suggestions}
                  width="max-w-full"
                  bottom={composerHeight() + 14}
                  room={paneHeight()}
                />
                <SubDialogComposerDock
                  farFromLatest={farFromLatest}
                  composerHeight={composerHeight}
                  composerWidth={composerWidth}
                  onJumpToLatest={scroller.jumpToLatest}
                  voice={voice}
                  withBottomPadding
                >
                  <If when={taskQuestion()}>
                    {(session) => (
                      <Reveal open>
                        <View class="pb-2">
                          <QuestionPanel
                            session={session()}
                            typing={composer.text().trim().length > 0}
                            composerFocused={composer.editor.isFocused}
                            live={props.active !== false && activeTaskQuestion() !== null}
                            inTaskView
                            queuedCount={taskQueuedCount()}
                            onAnswer={() => answerTaskQuestion(session())}
                            onReturnToOptions={() => composer.editor.blur()}
                          />
                        </View>
                      </Reveal>
                    )}
                  </If>
                  <SharedComposerShell
                    testID="task-thread-composer-bar"
                    inputTestID="task-thread-composer-input"
                    sendTestID="task-thread-send-btn"
                    stopTestID="task-thread-stop-btn"
                    micTestID="task-thread-mic-btn"
                    session={composer}
                    placeholder={taskPlaceholder()}
                    onPasteFiles={scopedComposer.onPasteFiles}
                    voice={voice}
                    canSend={canSend()}
                    busy={thread().sending}
                    running={running()}
                    singleRow={composerSingleRow()}
                    hideSend={activeTaskQuestion() !== null}
                    stopLabel={tr("taskThread.stopLabel")}
                    onSend={() => void sendDraft()}
                    onStop={() => void stopTaskThreadRun(props.todoId)}
                    header={
                      <>
                        <ComposerQuoteChip quote={quoted} onClear={() => quoted.set(null)} />
                        <If when={scopedComposer.attachmentsCount() > 0}>
                          <PendingAttachments
                            files={scopedComposer.attachments()}
                            scope={attachmentScope()}
                            testID={`task-pending-attachments-${props.todoId}`}
                          />
                        </If>
                      </>
                    }
                    controls={
                      <If when={!activeTaskQuestion()}>
                        <TaskModelPicker
                          todoId={props.todoId}
                          notice={() => limitSignIn(taskAccount())}
                        />
                      </If>
                    }
                    trailing={
                      <If when={activeTaskQuestion()}>
                        {(session) => (
                          <QuestionActions
                            session={session()}
                            onAnswer={() => answerTaskQuestion(session())}
                          />
                        )}
                      </If>
                    }
                    leading={
                      <NativeTooltip
                        text={tr("taskThread.actionsLabel")}
                        testID="tooltip-task-thread-menu"
                        class="shrink-0"
                      >
                        <MenuButton
                          testID="task-thread-menu-btn"
                          above
                          accessibilityLabel={tr("taskThread.actionsLabel")}
                          items={() => [
                            { id: "upload-files", label: tr("convMenu.files"), onPress: scopedComposer.pickFiles },
                            { id: "upload-images", label: tr("convMenu.images"), onPress: scopedComposer.pickImages },
                            { kind: "separator" as const },
                            ...taskMenuItems(t(), { inTaskTab: true }),
                          ]}
                          class="h-7 w-7 rounded-full items-center justify-center shrink-0"
                        >
                          <Icon name="plus-20" size={18} tone="fg" />
                        </MenuButton>
                      </NativeTooltip>
                    }
                  />
                </SubDialogComposerDock>
              </If>
            </>
          )}
        </If>
        <FileDropOverlay active={scopedComposer.fileDropActive()} />
      </View>
    </TranscriptQuoteContext.Provider>
  );
}
