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
import { openMacPermissionPane } from "../../api/auth-and-machines";
import { fetchOarContextBreakdown } from "../../api/cairn-client";
import type { MessageArrival } from "../../api/types";
import { parseSideChatCommand } from "../../lib/btw-command";
import { hasMarkdownList } from "../../lib/composer-doc";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import {
  composerBottomControlsWidth,
  quotedComposerBody,
  shouldRestoreClearedQuote,
  withOptionalQuote,
} from "../../lib/composer-shared-behavior";
import { lastSentConversationText, lastSentOarText } from "../../lib/composer-recall";
import { evalReadOnly } from "../../lib/eval-readonly";
import { defaultEffortFor, extractMessageText, isPureSystemNoise, phaseTone } from "../../lib/format";
import { mentionsAsText } from "../../lib/mentions";
import { resolveRunningArrival } from "../../lib/running-arrival";
import { markActiveShortcutTarget, registerShortcutTarget } from "../../lib/window-shortcuts";
import { answerFor, askAttachmentScope, pendingQuestionsForTask, sameQuestionCard } from "../../lib/pending-question";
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
  createSelectionHandlers,
  createTranscriptScroller,
  usePaneArea,
} from "../../lib/transcript-pane";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { readyAttachmentTokensFor } from "../../lib/question-answer-attachments";
import { createVoiceInput } from "../../lib/voice-input";
import {
  createVoiceConversation,
  latestSpokenReplyFromTranscript,
  latestWritingFromTranscript,
  resolveVoiceHost,
  unspokenMessageKey,
} from "../../lib/voice-conversation";
import { createVoiceSounds } from "../../lib/voice-sounds";
import {
  projectConversationTimeline,
  type TraceItem,
  taskCheckoutBranch,
  visibleReply,
} from "../../lib/work-trace";
import {
  allTodos,
  answerQuestion,
  answerTaskApproval,
  appZoom,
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
  showToast,
  stopTaskThreadRun,
  taskContextOf,
  taskModelChoiceOf,
  outboxForWorker,
  pendingAttachmentsFor,
  retryOfflineMessage,
  withdrawOfflineMessage,
  withdrawQueuedTaskThreadInput,
  taskAttachmentScope,
  taskThreadOf,
  uploadPastedFiles,
} from "../../store/app-store";
import { createComposerEditor } from "../../ui/composer-editor";
import { GlassFill } from "../../ui/glass-fill";
import { ContextRing, MacButton } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { Reveal } from "../../ui/reveal";
import { TopBarScroll } from "../../ui/top-bar";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import {
  acquireSharedDraftManager,
  ComposerQuoteChip,
  SelectionCommentOverlay,
  TaskModelPicker,
} from "../conversation/ConversationComposer";
import { LatestButton } from "../conversation/ConversationFind";
import { ConversationSurface } from "../conversation/ConversationSurface";
import { SubDialogComposerDock } from "../conversation/TranscriptOverlays";
import { createQuestionSession, QuestionPanel, type QuestionSession } from "../conversation/QuestionPanel";
import {
  createQuestionComposerBridge,
  QuestionComposerAttachments,
  QuestionComposerControls,
  QuestionComposerLeading,
} from "../conversation/QuestionComposerBridge";
import { ComposerSuggestionPanel, createComposerSuggestions } from "../conversation/ComposerSuggestions";
import { ComposerPlusMenu } from "../conversation/ConversationMenus";
import { FileDropOverlay } from "../conversation/FileDropOverlay";
import { PendingAttachments } from "../conversation/MessageAttachments";
import { SharedComposerShell } from "../conversation/SharedComposerShell";
import { limitSignIn } from "./TaskLimitNotice";
import {
  TaskThreadHandoffBanner,
  TaskThreadHelperTrace,
} from "./TaskThreadBanners";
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
  const running = () => Boolean(todo()?.oarSessionId) && phaseTone(todo()?.phase) === "running";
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
    thread().pendingInputs.filter((p) => p.sessionId === todo()?.oarSessionId),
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
  const composerWidth = signal(Math.max(240, seededRightWidth - 24));
  const paneHeight = signal(640);
  const attachmentScope = () => taskAttachmentScope(props.todoId);
  const scopedComposer = createScopedComposer({ scope: attachmentScope });
  const composerHeight = signal(72);
  const quoted = signal<{ msgId: string; text: string } | null>(null);
  const farFromLatest = signal(false);
  const initialBottomSettled = linkedSignal<boolean>(() => {
    void helper()?.session.id;
    return false;
  });
  let initialSettleTimer: ReturnType<typeof setTimeout> | undefined;
  let prevHasItems = false;
  let composerBarRef: ViewRef | undefined;
  let scrollRef: ScrollRef | undefined;
  let prevHelperId: string | undefined;
  const assistantViews = new Map<string, ViewRef>();
  const scrollCtrl = createTranscriptScrollState("bottom");
  cleanup(() => clearTimeout(initialSettleTimer));

  const scope = `todo:${props.todoId}`;
  const listenerId = Symbol(`task-composer:${props.todoId}`);
  const { manager: draftManager, release } = acquireSharedDraftManager();
  cleanup(release);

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
  const sendAction = useFallibleAction<"send" | "quote" | "approval">({ resetOn: () => props.todoId });
  let lastFailedSend: { body: string; arrival?: MessageArrival; sideChat?: string; key: "send" | "quote" } | null = null;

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
        if (!option) return;
        await sendAction.run(
          () => answerTaskApproval(latest.sessionId, latest.requestId, option.optionId, answers),
          { key: "approval", fallbackError: tr("taskThread.messagesError") },
        );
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
    session.submit();
  };
  const questionBridge = createQuestionComposerBridge({
    question: () => (props.active !== false && !archived() ? taskQuestion() : null),
    chatEditor: () => composer,
    chatHasDraft: () =>
      composer.text().trim().length > 0 || scopedComposer.attachmentsCount() > 0 || Boolean(quoted()),
    composerWidth,
    composerRef: () => composerBarRef,
    canBindTab: () =>
      props.active !== false &&
      !archived() &&
      !helper() &&
      !settingsOpen() &&
      !searchOpen() &&
      !mediaViewer() &&
      !onboardingOpen() &&
      suggestions.activeKey() === null,
    shortcutTargetKind: "task-thread",
  });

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

  const sendDraft = async (mode?: MessageArrival): Promise<boolean> => {
    if (untracked(archived)) return false;
    const words = untracked(composer.text);
    const quote = untracked(quoted);
    if (!untracked(() => scopedComposer.canSend(words)) || untracked(thread).sending || sendAction.pending()) return false;
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      const token = draftManager.beginSend(scope, words, listenerId);
      composer.setText("");
      const ok = await sendAction.run(
        async () => {
          const opened = await openSideChatTab({ initialPrompt: sideChat.question, scope });
          return opened ? { ok: true } : { ok: false, error: tr("btw.failedFallback") };
        },
        { key: "send", fallbackError: tr("btw.failedFallback") },
      );
      lastFailedSend = ok ? null : { body: words, sideChat: sideChat.question, key: "send" };
      if (ok) {
        void draftManager.commitSend(scope, token);
      } else {
        draftManager.abortSend(scope, token, words, listenerId);
        if (!untracked(composer.text)) composer.setText(words);
      }
      return ok;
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
    const token = draftManager.beginSend(scope, words, listenerId);
    composer.setText("");
    const ok = await dispatchThreadMessage(body, arrival, "send");
    if (ok) {
      void draftManager.commitSend(scope, token);
    } else {
      draftManager.abortSend(scope, token, words, listenerId);
      if (!untracked(composer.text)) composer.setText(words);
      if (quote && shouldRestoreClearedQuote({ ok, currentQuotePresent: Boolean(untracked(quoted)) })) {
        quoted.set(quote);
      }
    }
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
      const ok = await sendAction.run(
        async () => {
          const opened = await openSideChatTab({ initialPrompt: failed.sideChat ?? "", scope });
          return opened ? { ok: true } : { ok: false, error: tr("btw.failedFallback") };
        },
        { key: "send", fallbackError: tr("btw.failedFallback") },
      );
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

  const composer = createComposerEditor(
    () => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    (next) => {
      draftManager.edit(scope, next, listenerId);
    },
    () => {
      if (!untracked(voice.active) && !untracked(talk.active)) void sendDraft("queue");
    },
    () => {
      const last = untracked(() =>
        isOar()
          ? lastSentOarText(groupedOar(), unechoedInputs(), offlineWorkerMessages(), queuedOarInputs())
          : lastSentConversationText(visibleMessages(), offlineWorkerMessages()),
      );
      if (!last) return;
      composer.setText(last);
      draftManager.edit(scope, last, listenerId);
    },
  );
  cleanup(
    draftManager.subscribe(
      listenerId,
      () => scope,
      (_s, content) => {
        if (untracked(composer.text) === content) return;
        composer.setText(content);
      },
    ),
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
  const talk = createVoiceConversation({
    voice,
    words: composer.text,
    send: () => sendDraft("steer"),
    stop: () => stopTaskThreadRun(props.todoId),
    sending: () => thread().sending || sendAction.pending(),
    running,
    reply: () =>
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
    host: () => resolveVoiceHost(hostConfig, () => bootstrapData()?.teamId),
    onUnspoken: (why) => showToast(tr(unspokenMessageKey(why)), { tone: "warn" }),
  });
  createVoiceSounds({ talking: talk.active, hearing: voice.active });
  cleanup(talk.end);

  const transportKey = computed(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId ?? "";
    return host && teamId ? `${host.url}|${teamId}` : "";
  });
  effect(() => {
    void transportKey();
    untracked(() => void draftManager.activate(scope));
  });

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
  const canTalk = () => !archived() && !running() && !canSend() && voice.available();
  const taskPlaceholder = () => {
    if (talk.active()) {
      if (talk.phase() === "speaking") {
        return talk.canCutIn()
          ? tr("voiceControls.talkCutInPlaceholder")
          : tr("voiceControls.talkButtonBreakInPlaceholder");
      }
      return talk.phase() === "listening" && voice.active() ? tr("convPane.placeholderListening") : "";
    }
    return voice.active() ? tr("convPane.placeholderListening") : tr("taskThread.placeholder");
  };
  const composerSingleRow = () =>
    !composerNeedsTwoRows({
      draft: mentionsAsText(composer.text()),
      placeholder: taskPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: Boolean(taskContext()),
        hasVoiceButton: voice.available(),
        question: null,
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
    const existing = untracked(composer.text);
    const sep = existing.length > 0 && !existing.endsWith("\n") && hasMarkdownList(text) ? "\n" : "";
    composer.setText(`${existing}${sep}${text}`);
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
      isComposerFocused: () =>
        questionBridge.editingQuestion()
          ? Boolean(questionBridge.editor.editor.isFocused)
          : Boolean(composer.editor.isFocused),
      focusComposer: () => {
        if (questionBridge.editingQuestion()) questionBridge.editor.editor.focus();
        else focusTaskComposer();
      },
      appendText: (text) => {
        if (questionBridge.editingQuestion()) {
          const existing = questionBridge.editor.text();
          questionBridge.editor.setText(`${existing}${text}`);
          questionBridge.editor.editor.focus();
        } else {
          appendTaskComposer(text);
        }
      },
      pasteFiles: (paste) =>
        questionBridge.editingQuestion()
          ? questionBridge.onPasteFiles(paste)
          : uploadPastedFiles(paste, attachmentScope()),
      activeQuestion: () => {
        if (props.active === false) return null;
        const session = questionBridge.editingQuestion() ? activeTaskQuestion() : null;
        if (!session) return null;
        const prompt = session.card.questions[session.step()]!;
        const typed = session.draft();
        const canSubmit = Boolean(
          session.reviseLabel() !== null ||
            answerFor(prompt, {
              typed,
              checked: session.checked(),
              highlighted: session.highlighted(),
              attachments: readyAttachmentTokensFor(pendingAttachmentsFor(askAttachmentScope(session.card.requestId, session.step()))),
            }),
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
            questionBridge.blurEditor();
            session.move(by);
          },
          pick: (idx) => {
            questionBridge.blurEditor();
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
        onTouchStartCapture={() => markActiveShortcutTarget(shortcutTargetId)}
        onFileDragEnter={scopedComposer.onFileDragEnter}
        onFileDragLeave={scopedComposer.onFileDragLeave}
        onFileDrop={(e) => {
          if (questionBridge.editingQuestion()) {
            scopedComposer.onFileDragLeave();
            questionBridge.onDropUris(e.uris);
            return;
          }
          scopedComposer.onFileDrop(e);
        }}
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
                    selectionSource,
                    onQuoteSelection: (text) => handleQuote({ msgId: "menu", text }),
                    onSelectionRefresh: () => void pane.refresh(),
                    onAssistantView: (key, view) => {
                      if (view) assistantViews.set(key, view);
                      else assistantViews.delete(key);
                    },
                    helperShown: () => Boolean(helper()),
                    helperNode: () => (
                      <TaskThreadHelperTrace
                        todoId={props.todoId}
                        onAssistantView={(key, view) => {
                          if (view) assistantViews.set(key, view);
                          else assistantViews.delete(key);
                        }}
                      />
                    ),
                    handoffNode: () => <TaskThreadHandoffBanner todoId={props.todoId} todo={todo} />,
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
                        selectionHandlers={selectionHandlers}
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
                  suggestions={suggestions}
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
                            queuedCount={taskQueuedCount()}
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
                      <Each of={[questionBridge.editingQuestion() ? "question" : "chat"]} key={(slot) => slot}>
                        {(slot) =>
                          slot() === "question" && activeTaskQuestion() ? (
                            <SharedComposerShell
                              testID="task-thread-composer-bar"
                              sendTestID="task-thread-send-btn"
                              surfaceRef={(r) => {
                                composerBarRef = r;
                              }}
                              {...questionBridge.shellProps}
                              placeholder={questionBridge.placeholder()}
                              busy={questionBridge.busy()}
                              singleRow={questionBridge.singleRow()}
                              header={<QuestionComposerAttachments bridge={questionBridge} />}
                              leading={<QuestionComposerLeading bridge={questionBridge} />}
                              controls={<QuestionComposerControls bridge={questionBridge} />}
                            />
                          ) : (
                            <SharedComposerShell
                              testID="task-thread-composer-bar"
                              inputTestID="task-thread-composer-input"
                              sendTestID="task-thread-send-btn"
                              stopTestID="task-thread-stop-btn"
                              micTestID="task-thread-mic-btn"
                              talkTestID="task-thread-talk-btn"
                              surfaceRef={(r) => {
                                composerBarRef = r;
                              }}
                              session={composer}
                              placeholder={taskPlaceholder()}
                              onPasteFiles={scopedComposer.onPasteFiles}
                              voice={voice}
                              talk={talk}
                              canTalk={canTalk()}
                              canSend={canSend()}
                              busy={thread().sending || sendAction.pending()}
                              running={running()}
                              singleRow={composerSingleRow()}
                              hideSend={false}
                              stopLabel={tr("taskThread.stopLabel")}
                              onSend={() => void sendDraft()}
                              onQueueSend={() => void sendDraft("queue")}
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
                                <>
                                  <TaskModelPicker
                                    todoId={props.todoId}
                                    notice={() => limitSignIn(taskAccount())}
                                  />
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
                              leading={
                                <ComposerPlusMenu
                                  quiet={false}
                                  popupWidth={composerWidth()}
                                  composer={() => composerBarRef}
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
                            />
                          )
                        }
                      </Each>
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
