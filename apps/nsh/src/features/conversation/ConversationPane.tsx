import { clearHighlightedMessage, clearMessageJump, highlightedMessageId, pendingMessageJump } from "../../lib/message-jump";
import { resolveRunningArrival } from "../../lib/running-arrival";
import { isPhone, dockFoot} from "../../lib/phone";
import {
  cleanup,
  Clipboard,
  computed,
  createMotion,
  Easing,
  effect,
  keyboardFrame,
  reduceMotion,
  type ScrollRef,
  signal,
  Text,
  View,
  type ViewRef,
  untracked,
} from "nsh";
import { fetchChiefContextBreakdown, fetchOarContextBreakdown } from "../../api/cairn-client";
import { t } from "../../i18n";
import { type FindBlock } from "../../lib/conversation-find";
import {
  extractMessageText,
  isPureSystemNoise,
  isSubstantiveAssistantReply,
  phaseTone,
} from "../../lib/format";
import { markActiveShortcutTarget, registerShortcutTarget } from "../../lib/window-shortcuts";
import { panelResizing } from "../../lib/panel-resize";
import { parseSideChatCommand } from "../../lib/btw-command";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import {
  composerBottomControlsWidth,
  shouldRestoreClearedQuote,
  withOptionalQuote,
} from "../../lib/composer-shared-behavior";
import { lastSentConversationText, lastSentOarText } from "../../lib/composer-recall";
import { mentionsAsText } from "../../lib/mentions";
import { drawnPagesOf } from "../../lib/message-attachments";
import { consumeDirtyReplyContext } from "../../lib/reply-ui/memory";
import { readableReply } from "../../lib/reply-ui/readable";
import { isCardMessage } from "../../lib/code-card";
import { keyIn, waitingSecret, secretTitle} from "../../lib/secret-card";
import {
  askAttachmentScope,
  pendingQuestions,
  pendingQuestionsForTask,
  questionCardOf,
  quickAnswersOf,
  sameQuestionCard,
} from "../../lib/pending-question";
import { type ThreadLine, threadTranscript } from "../../lib/thread-steps";
import { placeReportedTasks } from "../../lib/reported-tasks";
import { placeStartedTasks } from "../../lib/started-tasks";
import { taskOriginConversation } from "../../lib/task-origin";
import { resolveTaskAccountState } from "../../lib/task-account";
import { createVoiceInput, type VoiceInput } from "../../lib/voice-input";
import {
  createVoiceConversation,
  latestSpokenReplyFromTranscript,
  latestWritingFromTranscript,
  resolveVoiceHost,
  unspokenMessageKey,
  type VoiceConversation,
} from "../../lib/voice-conversation";
import { createVoiceSounds } from "../../lib/voice-sounds";
import { learnCorrections } from "../../lib/voice-vocab";
import { openMacPermissionPane } from "../../api/auth-and-machines";
import type { MessageArrival } from "../../api/types";
import {
  createEndFollower,
  createTranscriptScrollState,
  endOffset,
  footUnderDock,
  latestTurnReplyKey,
  registerTranscriptMediaLoad,
} from "../../lib/transcript-follow";
import { createTranscriptScroller } from "../../lib/transcript-pane";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { registerTraceScrollHold } from "../../lib/trace-scroll-hold";
import {
  isStoredCall,
  projectConversationTimeline,
  taskCheckoutBranch,
  type TraceItem,
  visibleReply,
  type WorkStep,
} from "../../lib/work-trace";
import {
  activeRun,
  activeTodos,
  activeView,
  answerQuestion,
  bootstrapData,
  connectionState,
  conversationContext,
  coordinatorRecords,
  currentConversationId,
  currentModelMeta,
  currentOarSession,
  currentProject,
  currentTodo,
  dismissQuestion,
  earlierError,
  earlierLoading,
  ensureTodoDetail,
  followArtifactNotes,
  followTaskApps,
  followTaskSteps,
  hasEarlierRecords,
  helperView,
  hostConfig,
  liveActivity,
  liveStreamText,
  liveStreamThinking,
  loadEarlierRecords,
  mediaViewer,
  messages,
  messagesError,
  messagesKept,
  messagesLoading,
  modelSwitchMarks,
  oarRecords,
  onboardingOpen,
  outboxForConversation,
  outboxForWorker,
  pendingAttachmentsFor,
  pendingInputs,
  quotedSnippet,
  searchOpen,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  sendingMessage,
  serverAccountHost,
  settingsOpen,
  settledQuestions,
  showToast,
  stopActiveRun,
  submitMessage,
  traceLocale,
  viewKeyOf,
  openSideChatTab, appZoom, sidebarLaidWidth, sidebarOpen, uploadPastedFiles} from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { LoadingLine } from "../../ui/loading";
import { createDockTransition, sidebarSlide } from "../../ui/panel-slide";
import { REVEAL_MS, Reveal} from "../../ui/reveal";
import { TOP_BAR_HEIGHT } from "../../ui/scroll-edge";
import { TranscriptList } from "./TranscriptList";
import {
  appendToComposer,
  createManagedComposer,
  focusComposer,
  isComposerFocused,
  modelPickerOpen,
  toWindowQuestionControls,
  ComposerQuoteChip,
  ModelPickerPopover,
  SelectionCommentOverlay,
} from "./ConversationComposer";
import { ConversationTopBar, ComposerPlusMenu} from "./ConversationMenus";
import { createComposerSuggestions, ComposerSuggestionPanel} from "./ComposerSuggestions";
import { ConversationFind, findBarRoom, isFindOpen, LatestButton } from "./ConversationFind";
import { drawnPages } from "./ConversationMessageParts";
import { buildAppsAfterByMessage, buildConversationFindBlocks, buildConversationReadLines, groupModelSwitchMarksByAnchor, placedWorkEqual, placedWorkMapEqual, resolveComposerPlaceholderKey } from "./conversation-timeline";
import { createQuestionSession, QuestionPanel, type QuestionSession } from "./QuestionPanel";
import {
  createQuestionComposerBridge,
  QuestionComposerAttachments,
  QuestionComposerControls,
  QuestionComposerLeading,
} from "./QuestionComposerBridge";
import { handKeyToCard } from "../settings/SecretCard";
import { StartPage, startLift } from "../shell/StartPage";
import { MEASURE } from "../../ui/typography-tokens";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { readyAttachmentTokensFor } from "../../lib/question-answer-attachments";
import { FileDropOverlay, fileDropActive } from "./FileDropOverlay";
import { liveQuickReplies } from "../../../../../packages/shared/src/protocol/quick-replies";
import { type ConversationSurfaceMode, MainConversationSurface } from "./ConversationSurface";
import { Button } from "nsh/base";
import { startSuggestions } from "../../lib/start-suggestions";
import { FloatingSurface } from "../../ui/floating-primitives";
import { ContextRing } from "../../ui/primitives";
import { openTask } from "../../ui/task-menu";
import { Icon } from "../../ui/icons";
import { PendingAttachments } from "./MessageAttachments";
import { limitSignIn } from "../tasks/TaskLimitNotice";
import { PhoneComposer } from "./PhoneComposer.mobile";
import { PhoneVoicePanel } from "./PhoneVoicePanel";
import { SharedComposerShell } from "./SharedComposerShell";
import { VoiceFallbackNotice } from "./VoiceControls";

export { focusComposer, modelPickerOpen } from "./ConversationComposer";

const SECRET_BUTTONS_PX = 44;

let readLines: (() => ThreadLine[]) | undefined;

function copyText(text: string, done: string) {
  if (text) void Clipboard.writeText(text);
  showToast(text ? done : t("convPane.emptyCopy"));
}

export function copyConversation() {
  copyText(threadTranscript(readLines?.() ?? [], "Cairn"), t("convPane.copiedConversation"));
}

export function copyLatestReply() {
  const reply = (readLines?.() ?? []).filter((line) => line.from === "agent" && line.text.trim()).at(-1);
  copyText(reply?.text.trim() ?? "", t("convPane.copiedLatestReply"));
}

let composerVoice: VoiceInput | undefined;
let composerTalk: VoiceConversation | undefined;

export function toggleVoiceInput() {
  if (composerTalk && untracked(composerTalk.active)) composerTalk.toggleMute();
  else composerVoice?.toggle();
}

export function ConversationPane(props: { bottomInset?: () => number } = {}) {
  const paneWidth = signal(640);
  const paneHeight = signal(0);
  const composerHeight = signal(68);
  const narrow = () => paneWidth() < 520;
  const surfaceMode = (): ConversationSurfaceMode => (activeView().kind === "worker" && Boolean(currentTodo()?.oarSessionId) ? "worker" : "chief");
  const { composer, draftManager, currentDraftScope, sendAndEmpty, clearCurrentDraft } = createManagedComposer(
    () => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    () => {
      if (!untracked(voice.active) && !untracked(talk.active)) void sendDraft("queue");
    },
    () =>
      surfaceMode() === "worker"
        ? lastSentOarText(groupedOar(), unechoedInputs(), offlineWorkerMessages(), queuedOarInputs())
        : lastSentConversationText(messages(), offlineConversationMessages()),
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
          ? { label: t("convPane.openSettings"), testID: "voice-open-settings", onPress: () => void openMacPermissionPane("privacy") }
          : undefined,
      }),
  });
  composerVoice = voice;
  cleanup(voice.leave);
  const talk = createVoiceConversation({
    voice,
    words: composer.text,
    send: () => sendDraft("interrupt"),
    stop: () => stopActiveRun(),
    sending: sendingMessage,
    running: () => isRunningNow(),
    reply: () =>
      latestSpokenReplyFromTranscript({
        isOar: surfaceMode() === "worker",
        oarItems: groupedOar(),
        messages: messages(),
        extractText: (raw) => extractMessageText(visibleReply(raw)),
      }),
    writing: () =>
      latestWritingFromTranscript({
        isOar: surfaceMode() === "worker",
        oarItems: groupedOar(),
        streamText: liveStreamText(),
      }),
    host: () => resolveVoiceHost(hostConfig, () => bootstrapData()?.teamId),
    onUnspoken: (why) => showToast(t(unspokenMessageKey(why)), { tone: "warn" }),
  });
  composerTalk = talk;
  createVoiceSounds({ talking: talk.active, hearing: voice.active });
  cleanup(talk.end);
  effect(() => {
    void currentDraftScope();
    untracked(talk.end);
    untracked(voice.leave);
  });
  const draft = composer.text;
  const suggestions = createComposerSuggestions(composer.editor, {
    running: () => isRunningNow(),
    quiet: () => false,
    pickModel: () => modelPickerOpen.set(true),
  });
  const composerWidth = signal(720);
  const scopedComposer = createScopedComposer({ fileDropSignal: fileDropActive });
  followArtifactNotes();
  followTaskApps();

  const switchMarksByAnchor = computed(() =>
    groupModelSwitchMarksByAnchor(modelSwitchMarks(), viewKeyOf(activeView()), messages(), isPureSystemNoise),
  );
  const emptySwitchMarks: ReturnType<typeof modelSwitchMarks> = [];
  const switchMarksAfter = (visibleId: string | null) => switchMarksByAnchor().get(visibleId) ?? emptySwitchMarks;

  const composerPlaceholder = () => {
    const key = resolveComposerPlaceholderKey({
      talkActive: talk.active(),
      talkPhase: talk.phase(),
      talkCanCutIn: talk.canCutIn(),
      voiceActive: voice.active(),
      isWorker: activeView().kind === "worker",
      narrow: narrow(),
    });
    return key ? t(key) : "";
  };

  const canTalk = () => !isRunningNow() && !canSend() && voice.available();
  const leaveVoice = () =>
    talk.active() ? { id: "talk-end", label: t("voiceControls.talkEnd"), onPress: talk.end } : null;

  const boxWidth = () => (starting() ? MEASURE.startComposer : MEASURE.composer);
  const composerSingleRow = () =>
    !composerNeedsTwoRows({
      draft: mentionsAsText(draft()),
      placeholder: composerPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: Boolean(conversationContext()),
        hasVoiceButton: voice.available(),
        question: null,
        modelLabel: selectedModelLabel() || t("modelPicker.emptyDefault"),
        hasModelChoice: Boolean(selectedModelChoice()),
        thinkingLevel: selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null,
      }),
      attachments: scopedComposer.attachmentsCount() + (quotedSnippet() ? 1 : 0),
      voiceActive: voice.active() || talk.active(),
    });

  let composerBarRef: ViewRef | undefined;
  let scrollRef: ScrollRef | undefined;
  const stageMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const dockTransition = createDockTransition();
  const leavingStart = signal<{
    projectName: string | null;
    lift: number;
    dockHeight: number;
    suggestions: ReturnType<typeof startSuggestions>;
  } | null>(null);
  let prevViewKey = "";
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  const farFromLatest = signal(false);
  const scrollCtrl = createTranscriptScrollState("bottom");
  const assistantViews = new Map<string, ViewRef>();
  let mediaResized = false;
  let mediaTimer: ReturnType<typeof setTimeout> | undefined;
  const endFollower = createEndFollower(
    () => scroller.followBottom(false),
    () => {
      const snap = scrollCtrl.snapshot();
      return snap.mode === "bottom" && snap.pinned && !snap.held && !snap.userDragging;
    },
  );
  const scroller = createTranscriptScroller({
    ctrl: scrollCtrl,
    farFromLatest,
    getScrollRef: () => scrollRef,
    getReplyView: (key) => assistantViews.get(key),
    getViewportHeight: () => paneHeight(),
    scrollMeta: () => ({
      hasEarlier: surfaceMode() === "worker" && !helperView() && hasEarlierRecords(),
      earlierLoading: earlierLoading(),
      earlierError: Boolean(earlierError()),
      running: isRunningNow(),
    }),
    onBeforeScrollEvent: () => {
      if (secretWanted()) void placeSecret();
    },
    onAutoLoad: () => triggerEarlierLoad(false),
    onCancelFollow: () => endFollower.cancel(),
  });
  cleanup(() => {
    scroller.dispose();
    clearTimeout(mediaTimer);
  });
  let lastComposerHeight = 68;
  let lastSpacerWidth = -1;
  let lastSpacerTop = 0;
  let answerSettling = false;

  const isTopOfReplyMode = () => activeView().kind === "worker" || Boolean(helperView());

  const triggerEarlierLoad = (retry = false) => {
    if (surfaceMode() === "chief" || helperView()) return;
    if (!hasEarlierRecords() || earlierLoading() || (!retry && Boolean(earlierError()))) return;
    const prevCount = untracked(oarRecords).length;
    scrollCtrl.beginEarlierPrepend();
    void loadEarlierRecords().then((loaded) => {
      if (!loaded) {
        scrollCtrl.cancelEarlierPrepend();
        return;
      }
      const added = Math.max(0, untracked(oarRecords).length - prevCount);
      scrollCtrl.notifyEarlierPrepended(added);
    });
  };

  const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
    a.size === b.size && [...a].every((id) => b.has(id));
  const workerRunning = computed(
    () =>
      activeView().kind === "worker" &&
      Boolean(currentTodo()?.oarSessionId) &&
      phaseTone(currentTodo()?.phase) === "running",
  );
  const unechoedInputs = computed(() =>
    pendingInputs().filter((p) => p.sessionId === currentTodo()?.oarSessionId),
  );
  const offlineWorkerMessages = computed(() => outboxForWorker(hostConfig(), currentTodo()?.id ?? null));
  const offlineConversationMessages = computed(() => {
    const view = activeView();
    if (view.kind === "worker") return [];
    const teamId = bootstrapData()?.teamId ?? null;
    const projectId = view.kind === "project" ? view.projectId : null;
    return outboxForConversation(hostConfig(), currentConversationId() ?? null, projectId, teamId);
  });
  const queuedOarInputs = computed(() => {
    const sid = currentTodo()?.oarSessionId;
    const session = currentOarSession();
    return sid && session?.id === sid ? (session.queuedInputs ?? []) : [];
  });
  const queuedChiefIds = computed(
    () => {
      const convId = currentConversationId();
      if (!convId) return new Set<string>();
      const thread = bootstrapData()?.chiefThreads.find((t) => t.id === convId);
      return new Set((thread?.pending ?? []).filter((p) => p.state === "queued" || p.state === "held").map((p) => p.messageId));
    },
    { equals: setsEqual },
  );
  const groupedHelperOar = computed(() => {
    const view = helperView();
    return view ? projectConversationTimeline({ mode: "worker", records: view.records, active: view.session.status === "active" }).items : [];
  });
  const isRunningNow = () =>
    workerRunning() || Boolean(activeRun() && (activeRun() as { phase?: string }).phase !== "holding_updates") || liveStreamText().length > 0 || liveStreamThinking();

  effect(() => {
    const v = activeView();
    const key =
      v.kind === "coordinator" ? "coord" : v.kind === "project" ? `p:${v.projectId}` : `w:${v.todoId}`;
    if (key === prevViewKey) return;
    prevViewKey = key;
    if (untracked(dockTransition.startLeaving) || untracked(leavingStart) !== null) {
      queueMicrotask(() => {
        dockTransition.reset();
        leavingStart.set(null);
      });
    } else {
      dockTransition.reset();
    }
    prevTailCount = 0;
    lastSpacerTop = 0;
    assistantViews.clear();
    scroller.cancelFollow();
    clearTimeout(mediaTimer);
    mediaResized = false;
    const jumpingHere = untracked(pendingMessageJump)?.viewKey === viewKeyOf(v);
    if (!jumpingHere) clearHighlightedMessage();
    scrollCtrl.setMode(v.kind === "worker" || Boolean(untracked(helperView)) ? "top-of-reply" : "bottom");
    scrollCtrl.reset({ pinned: !jumpingHere, held: jumpingHere });
    if (untracked(farFromLatest)) queueMicrotask(() => farFromLatest.set(false));
    void stageMotion.play({
      duration: 180,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [0.35, 1], translateY: [5, 0] },
    });
    if (!isPhone && !untracked(overlayOpen)) {
      setTimeout(() => {
        if (!untracked(overlayOpen)) focusComposer();
      }, 0);
    }
  });

  let prevQuestionId: string | null = null;
  let prevCollapsed = false;
  effect(() => {
    const q = question();
    const id = q?.card.requestId ?? null;
    const isCollapsed = q?.collapsed() ?? false;
    const justCollapsed = id !== null && id === prevQuestionId && !prevCollapsed && isCollapsed;
    prevQuestionId = id;
    prevCollapsed = isCollapsed;
    if (justCollapsed) {
      focusComposer();
      return;
    }
    if (q !== null && !isCollapsed && untracked(draft).trim().length === 0) {
      composer.editor.blur();
    }
  });

  const replyAction = useFallibleAction({ resetOn: () => viewKeyOf(activeView()) });
  let lastSuggestedIndex: number | null = null;
  const runningStepId = () => {
    const run = activeRun();
    return run && typeof run === "object" && "stepId" in run && typeof (run as { stepId?: unknown }).stepId === "string"
      ? (run as { stepId: string }).stepId
      : null;
  };
  const suggestedReplies = computed(
    () => (activeView().kind === "worker" ? [] : liveQuickReplies(messages(), { running: isRunningNow(), runningStepId: runningStepId() })),
    { equals: (a, b) => a.join("\n") === b.join("\n") },
  );
  const sendSuggested = async (index: number) => {
    const text = suggestedReplies()[index];
    if (!text || replyAction.pending()) return;
    lastSuggestedIndex = index;
    const deferQuestions = Boolean(question()?.collapsed());
    await replyAction.run(
      async () =>
        (await submitMessage(text, undefined, undefined, {
          includeComposerAttachments: false,
          ...(deferQuestions ? { deferQuestions: true } : {}),
        }))
          ? { ok: true }
          : { ok: false, error: t("attachments.sendFailedOffline") },
      { fallbackError: t("attachments.sendFailedOffline") },
    );
  };
  const holdStill = () => {
    scrollCtrl.onTraceHold();
    mediaResized = false;
    scroller.cancelFollow();
    clearTimeout(mediaTimer);
  };
  cleanup(registerTraceScrollHold(holdStill));
  cleanup(
    registerTranscriptMediaLoad(() => {
      const snap = scrollCtrl.snapshot();
      if (snap.mode !== "bottom" || !snap.pinned || snap.held) return;
      mediaResized = true;
      clearTimeout(mediaTimer);
      mediaTimer = setTimeout(() => {
        mediaResized = false;
      }, 300);
      endFollower.schedule();
    }),
  );

  effect(() => {
    const view = helperView();
    const nextMode = isTopOfReplyMode() ? "top-of-reply" : "bottom";
    if (scrollCtrl.mode() !== nextMode) {
      scrollCtrl.setMode(nextMode);
      if (nextMode === "top-of-reply") endFollower.cancel();
    }
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevTailCount = 0;
      scrollCtrl.reset({ pinned: true, held: false });
      if (untracked(farFromLatest)) queueMicrotask(() => farFromLatest.set(false));
    }
    if (nextMode === "top-of-reply") {
      const items = view ? groupedHelperOar() : groupedOar();
      const latestKey = latestTurnReplyKey(items, !view && unechoedInputs().length > 0);
      scroller.syncReplyFollow({ latestReplyKey: latestKey, hasItems: items.length > 0, onlyMode: "top-of-reply" });
      return;
    }
    const count =
      messages().length + oarRecords().length + coordinatorRecords().length + modelSwitchMarks().length + unechoedInputs().length;
    const streaming = liveStreamText().length;
    if (count === 0 && streaming === 0) return;
    const isInitial = prevTailCount === 0;
    if (streaming > 0 || count > prevTailCount) answerSettling = false;
    prevTailCount = count + streaming;
    scroller.scheduleBottomFollow({ animated: !isInitial && streaming === 0, settleMs: 700, onlyMode: "bottom" });
  });

  effect(() => {
    if (settledQuestions().size > 0) answerSettling = true;
  });

  const headerTitle = () => {
    const v = activeView();
    if (v.kind === "coordinator") return "Coordinator";
    if (v.kind === "project") return currentProject()?.name ?? t("convPane.projectFallback");
    return currentTodo()?.title ?? "Worker";
  };

  const nonNoiseMessages = computed(() => messages().filter((m) => !isPureSystemNoise(m)));
  const coordinatorRunning = () => isRunningNow() || liveActivity().length > 0;
  const coordinatorWork = computed(() =>
    projectConversationTimeline({
      mode: "coordinator",
      messages: nonNoiseMessages(),
      records: coordinatorRecords(),
      running: coordinatorRunning(),
    }),
  );
  const coordinatorFolded = computed(() => coordinatorWork().folded, { equals: setsEqual });
  const coordinatorWorkBefore = computed(() => coordinatorWork().before, { equals: placedWorkMapEqual });
  const coordinatorWorkTrailing = computed(() => coordinatorWork().trailing, {
    equals: (a, b) => (a === b ? true : !a || !b ? false : placedWorkEqual(a, b)),
  });
  const startedTasks = computed(() =>
    placeStartedTasks(nonNoiseMessages(), activeTodos(), coordinatorFolded()),
  );
  const reportedTasks = computed(() =>
    placeReportedTasks(
      nonNoiseMessages(),
      coordinatorFolded(),
      (m) => isSubstantiveAssistantReply(m, extractMessageText(visibleReply(m.content))),
    ),
  );
  const appsAfterByMessage = computed(() => buildAppsAfterByMessage(messages(), reportedTasks()));
  const emptyTodoIds: string[] = [];
  const appsAfter = () => (id: string) => appsAfterByMessage().get(id) ?? emptyTodoIds;
  const coveredSince = computed(() => coordinatorRecords()[0]?.at ?? Number.POSITIVE_INFINITY);
  const visibleMessages = computed(() =>
    nonNoiseMessages().filter(
      (m) =>
        !startedTasks().calls.has(m.id) &&
        !reportedTasks().ids.has(m.id) &&
        !coordinatorFolded().has(m.id) &&
        !(isStoredCall(m) && new Date(m.createdAt ?? 0).getTime() >= coveredSince()),
    ),
  );
  const visibleIndexById = computed(() => new Map(visibleMessages().map((m, i) => [m.id, i])));
  const leadsOn = (id: string) => {
    const idx = visibleIndexById().get(id);
    const next = idx === undefined ? undefined : visibleMessages()[idx + 1];
    if (next && isCardMessage(next.content)) return true;
    return next ? startedTasks().before.has(next.id) : startedTasks().trailing.length > 0;
  };
  const runningTaskSessions = computed(
    () =>
      [...startedTasks().before.values(), startedTasks().trailing]
        .flat()
        .flatMap((t) => (t.oarSessionId && phaseTone(t.phase) === "running" ? [t.oarSessionId] : []))
        .sort(),
    { equals: (a, b) => a.join() === b.join() },
  );
  effect(() => {
    followTaskSteps(activeView().kind === "worker" ? [] : runningTaskSessions());
  });
  cleanup(() => followTaskSteps([]));
  const awaitedReply = computed(() => {
    const last = visibleMessages().findLast((message) => message.role === "user" || extractMessageText(visibleReply(message.content)).length > 0);
    return last && last.role !== "user" ? last.id : null;
  });
  const chiefWorkState = (id: string, steps: WorkStep[]): TraceItem["state"] => {
    if (steps.some((s) => s.status === "stopped")) return "stopped";
    if (visibleMessages().at(-1)?.id === id && isRunningNow()) return "active";
    return undefined;
  };
  const groupedOar = computed(() => projectConversationTimeline({ mode: "worker", records: oarRecords(), active: workerRunning() }).items);
  const checkoutBranch = computed(() => taskCheckoutBranch(oarRecords()));
  const taskOrigin = computed(() =>
    activeView().kind === "worker" ? taskOriginConversation(currentTodo(), bootstrapData(), traceLocale()) : null,
  );

  const findBlocks = (): FindBlock[] => {
    const visible = visibleMessages();
    const visibleIds = new Set(visible.map((m) => m.id));
    const foldedCards = messages().filter(
      (m) => !visibleIds.has(m.id) && coordinatorFolded().has(m.id) && questionCardOf(m.content) !== null,
    );
    return buildConversationFindBlocks({
      mode: surfaceMode(),
      groupedOar: groupedOar(),
      visibleMessages: foldedCards.length > 0 ? [...visible, ...foldedCards] : visible,
    });
  };

  readLines = () =>
    buildConversationReadLines({
      mode: surfaceMode(),
      groupedOar: groupedOar(),
      visibleMessages: visibleMessages(),
    });

  const taskRequest = () => (currentTodo()?.spec ?? "").trim();
  effect(() => {
    const id = currentTodo()?.id;
    if (id !== undefined) void ensureTodoDetail(id);
  });
  const taskReplies = computed(() =>
    surfaceMode() === "worker"
      ? groupedOar().flatMap((item) => (item.kind === "assistant" || item.kind === "user" ? [item.text] : []))
      : [],
  );
  effect(() => {
    const next = drawnPagesOf(
      surfaceMode() === "worker"
        ? taskReplies()
        : (readLines?.() ?? []).map((line) => line.text),
    );
    const prev = untracked(drawnPages);
    if (prev.size === next.size && [...next].every((id) => prev.has(id))) return;
    queueMicrotask(() => drawnPages.set(next));
  });
  const taskAccount = computed(() =>
    resolveTaskAccountState({
      session: currentOarSession(),
      todo: currentTodo(),
      machines: bootstrapData()?.machines ?? [],
      serverHost: serverAccountHost(),
      records: oarRecords(),
    }),
  );
  const canSend = () => scopedComposer.canSend(draft());

  const pendingQueue = computed(() => {
    if (surfaceMode() === "worker") {
      const todo = currentTodo();
      if (!todo) return [];
      return pendingQuestionsForTask({
        todo,
        messages: messages(),
        bootstrap: bootstrapData(),
        settled: settledQuestions(),
      });
    }
    const threadId = currentConversationId();
    if (!threadId) return [];
    return pendingQuestions(messages(), settledQuestions()).map((card) => ({ card, threadId }));
  });
  const pendingCard = computed(() => pendingQueue()[0] ?? null, {
    equals: (a, b) => a?.card.requestId === b?.card.requestId && a?.threadId === b?.threadId,
  });
  const livePendingCard = computed(() => pendingQueue()[0]?.card ?? null, {
    equals: sameQuestionCard,
  });
  const queuedQuestionCount = () => Math.max(0, pendingQueue().length - 1);
  const asked = computed(() => {
    const found = pendingCard();
    if (!found) return null;
    const readCard = () => {
      const current = livePendingCard();
      return current && current.requestId === found.card.requestId ? current : found.card;
    };
    const quick = surfaceMode() === "chief" && !found.card.merge && quickAnswersOf(found.card) !== null;
    return {
      session: createQuestionSession(
        readCard,
        (answers) => answerQuestion(found.card.requestId, answers, found.threadId),
        () => dismissQuestion(found.card.requestId, found.threadId),
      ),
      quick,
    };
  });
  const secretWanted = computed(() => (surfaceMode() === "worker" ? null : waitingSecret(messages())), {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const secretViews = new Map<string, ViewRef>();
  const messageViews = new Map<string, ViewRef>();
  const revealJumpedMessage = async (messageId: string) => {
    const [box, page] = await Promise.all([messageViews.get(messageId)?.measure(), scrollRef?.measure()]);
    if (!box || !page) return;
    holdStill();
    const top = box.pagePosition.y - page.pagePosition.y;
    scrollRef?.scrollTo({ y: Math.max(0, scrollCtrl.snapshot().lastOffsetY + top - TOP_BAR_HEIGHT - 24), animated: false });
    clearMessageJump();
  };
  effect(() => {
    const target = pendingMessageJump();
    if (!target || target.viewKey !== viewKeyOf(activeView())) return;
    if (!visibleMessages().some((m) => m.id === target.messageId)) return;
    holdStill();
    setTimeout(() => void revealJumpedMessage(target.messageId), 0);
  });
  const secretAbove = signal(false);
  const secretBox = async () => {
    const card = untracked(secretWanted);
    const [box, page] = await Promise.all([card ? secretViews.get(card.requestId)?.measure() : null, scrollRef?.measure()]);
    return box && page ? { top: box.pagePosition.y - page.pagePosition.y, height: box.bounds.size.height } : null;
  };
  const placeSecret = async () => {
    const box = await secretBox();
    secretAbove.set(box !== null && box.top + box.height < TOP_BAR_HEIGHT + SECRET_BUTTONS_PX);
  };
  const showSecret = async () => {
    const box = await secretBox();
    if (!box) return;
    holdStill();
    scrollRef?.scrollTo({ y: Math.max(0, scrollCtrl.snapshot().lastOffsetY + box.top - TOP_BAR_HEIGHT - 24), animated: true });
  };
  effect(() => {
    void secretWanted();
    void messages().length;
    setTimeout(() => void placeSecret(), 0);
  });
  const keptFromSending = (): boolean => {
    const card = untracked(secretWanted);
    const typed = untracked(draft);
    const key = card ? keyIn(typed) : null;
    if (!card || !key) return false;
    handKeyToCard(card.requestId, key);
    const words = typed.replace(key, "").replace(/ {2,}/g, " ").trim();
    composer.setText(words);
    if (!words) void draftManager.clear(untracked(currentDraftScope));
    void showSecret();
    return true;
  };
  let draftLength = 0;
  effect(() => {
    const { length } = draft();
    const pasted = length - draftLength > 1;
    draftLength = length;
    if (pasted) queueMicrotask(keptFromSending);
  });
  const thinkingAloud = () => liveStreamThinking() && !asked();
  const question = () => (asked()?.quick ? null : (asked()?.session ?? null));
  const activeQuestion = () => {
    const session = question();
    return session && !session.collapsed() ? session : null;
  };
  const cardShown = signal<QuestionSession | null>(null);
  const starting = () =>
    !messagesLoading() && (!messagesError() || messagesKept()) && visibleMessages().length === 0 && (connectionState() === "connected" || bootstrapData() !== null) && activeView().kind !== "worker";
  const dockLift = () => (starting() ? startLift(paneHeight(), composerHeight()) : 0);
  const follow = createMotion({ initial: { translateY: 0 } });
  const endAt = (top: number) => endOffset({ top, dock: composerHeight(), viewport: paneHeight() });
  let glide = { from: 0, at: 0 };
  const easePage = (moved: number) => {
    if (moved === 0 || reduceMotion()) return;
    const left = Math.max(0, 1 - (Date.now() - glide.at) / REVEAL_MS);
    glide = { from: moved + glide.from * left * left, at: Date.now() };
    void follow.play({ keyframes: { translateY: [glide.from, 0] }, duration: REVEAL_MS, easing: "easeOut" });
  };
  const followDock = (height: number) => {
    const rounded = Math.round(height);
    const before = endAt(lastSpacerTop);
    if (untracked(composerHeight) !== rounded) composerHeight.set(rounded);
    const snap = scrollCtrl.snapshot();
    if (cardShown() && snap.pinned && !snap.held && !snap.userDragging) easePage(endAt(lastSpacerTop) - before);
  };
  let wasPanelResizing = false;
  effect(() => {
    const active = panelResizing();
    if (wasPanelResizing && !active) {
      const snap = scrollCtrl.snapshot();
      if (snap.mode === "bottom" && snap.pinned && !snap.held && !snap.userDragging) {
        endFollower.schedule();
      }
    }
    wasPanelResizing = active;
  });
  effect(() => {
    const session = question();
    if (session && untracked(cardShown) !== session) {
      queueMicrotask(() => {
        if (untracked(question) === session) cardShown.set(session);
      });
    }
  });
  const answerWithDraft = (session: QuestionSession) => {
    session.submit();
  };
  const questionBridge = createQuestionComposerBridge({
    question,
    chatEditor: () => composer,
    chatHasDraft: () => draft().trim().length > 0 || scopedComposer.attachmentsCount() > 0 || Boolean(quotedSnippet()),
    canBindTab: () => !overlayOpen() && suggestions.activeKey() === null,
    shortcutTargetKind: "conversation",
  });

  const sendDraft = async (mode?: MessageArrival): Promise<boolean> => {
    const waiting = asked();
    if (waiting && waiting.quick && canSend()) {
      if (waiting.session.submit(draft())) {
        clearCurrentDraft();
        return true;
      }
      return false;
    }
    if (!canSend() || sendingMessage() || keptFromSending()) return false;
    const deferQuestions = Boolean(question());
    const quote = quotedSnippet();
    const words = draft();
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      return sendAndEmpty(() =>
        openSideChatTab({ initialPrompt: sideChat.question, scope: currentDraftScope() }),
      );
    }
    const lastVoice = voice.consumeLastVoiceText();
    if (lastVoice) learnCorrections(lastVoice, words);
    const replyState = consumeDirtyReplyContext(currentDraftScope());
    const body = withOptionalQuote(quote?.text, words);
    const arrival: MessageArrival | undefined = isRunningNow()
      ? resolveRunningArrival({ streamingProse: liveStreamText().length > 0, explicitMode: mode })
      : undefined;
    scrollCtrl.onSend();
    if (quote) quotedSnippet.set(null);
    if (untracked(starting)) {
      const lift = untracked(dockLift);
      leavingStart.set({
        projectName:
          untracked(activeView).kind === "project"
            ? (untracked(currentProject)?.name ?? t("convPane.thisProjectFallback"))
            : null,
        lift,
        dockHeight: untracked(composerHeight),
        suggestions: startSuggestions({
          todos: untracked(activeTodos),
          projectId: untracked(activeView).kind === "project" ? (untracked(currentProject)?.id ?? null) : null,
          hasRepo: Boolean(
            untracked(currentProject)?.repoKind ||
              untracked(currentProject)?.githubRepo ||
              untracked(currentProject)?.localPath,
          ),
        }),
      });
      dockTransition.dockFrom(lift);
      if (!reduceMotion()) {
        void stageMotion.play({
          duration: 200,
          delay: 80,
          easing: Easing.out(Easing.cubic),
          keyframes: { opacity: [0, 1], translateY: [14, 0] },
        });
      }
    }
    const sent = await sendAndEmpty(() =>
      submitMessage(body, arrival, replyState, deferQuestions ? { deferQuestions: true } : undefined),
    );
    if (quote && shouldRestoreClearedQuote({ ok: sent, currentQuotePresent: Boolean(quotedSnippet()) }))
      quotedSnippet.set(quote);
    return sent;
  };

  const blockingOverlayOpen = () =>
    Boolean(
      settingsOpen() ||
        searchOpen() ||
        modelPickerOpen() ||
        mediaViewer() ||
        isFindOpen() ||
        onboardingOpen() ||
        helperView(),
    );
  const overlayOpen = () => Boolean(blockingOverlayOpen());

  const handleQuoteSnippet = (snippet: { msgId: string; text: string }) => {
    quotedSnippet.set(snippet);
    focusComposer();
  };

  cleanup(
    registerShortcutTarget({
      id: "conversation",
      kind: "conversation",
      isOverlayOpen: blockingOverlayOpen,
      hasTextSelection: () => Boolean(selectionQuote()),
      clearTextSelection: () => selectionQuote.set(null),
      isComposerFocused: () =>
        questionBridge.editingQuestion() ? Boolean(questionBridge.editor.editor.isFocused) : isComposerFocused(),
      focusComposer: () => {
        if (questionBridge.editingQuestion()) questionBridge.editor.editor.focus();
        else focusComposer();
      },
      appendText: (text) => {
        if (questionBridge.editingQuestion()) {
          const existing = questionBridge.editor.text();
          questionBridge.editor.setText(`${existing}${text}`);
          questionBridge.editor.editor.focus();
        } else {
          appendToComposer(text);
        }
      },
      pasteFiles: (paste) =>
        questionBridge.editingQuestion() ? questionBridge.onPasteFiles(paste) : uploadPastedFiles(paste),
      activeQuestion: () => {
        const session = questionBridge.editingQuestion() ? activeQuestion() : null;
        const atts = session
          ? readyAttachmentTokensFor(pendingAttachmentsFor(askAttachmentScope(session.card.requestId, session.step())))
          : [];
        return toWindowQuestionControls(session, session?.draft() ?? "", () => composer.editor.blur(), answerWithDraft, atts);
      },
    }),
  );

  return (
    <TranscriptQuoteContext.Provider value={{ onQuote: handleQuoteSnippet }}>
    <View
      testID="conversation-pane"
      focusable
      onFocus={() => markActiveShortcutTarget("conversation")}
      onTouchStartCapture={() => markActiveShortcutTarget("conversation")}
      onFileDragEnter={scopedComposer.onFileDragEnter}
      onFileDragLeave={scopedComposer.onFileDragLeave}
      onFileDrop={scopedComposer.onFileDrop}
      class={`flex-1 bg-background ${sidebarSlide.arriving() ? "" : "overflow-hidden"}`}
      onLayout={(e) => {
        const w = Math.round(e.bounds.size.width);
        const h = Math.round(e.bounds.size.height);
        if (w > 0 && untracked(paneWidth) !== w) paneWidth.set(w);
        if (h > 0 && untracked(paneHeight) !== h) paneHeight.set(h);
        scrollCtrl.noteViewportHeight(h);
      }}
    >
      <ConversationTopBar title={headerTitle} onCopyConversation={copyConversation} />

      <TranscriptList
        testID="conversation-scroll"
        surface="background"
        foot={starting() || helperView() ? undefined : composerHeight()}
        scrollRef={(ref) => {
          scrollRef = ref;
        }}
        scroller={scroller}
        contentClass={`w-full ${MEASURE.conversation} self-center ${isPhone ? "px-4" : "px-10"} pb-5 gap-7`}
        contentStyle={{ ...follow.style, paddingTop: 24 + findBarRoom() }}
        style={stageMotion.style}
        spacerHeight={footUnderDock(composerHeight())}
        onSpacerPress={() => {
          if (!overlayOpen() && !selectionQuote()) focusComposer();
        }}
        onSpacerLayout={(e) => {
          const ch = composerHeight();
          const sw = e.bounds.size.width;
          const composerResized = ch !== lastComposerHeight;
          const widthResized = lastSpacerWidth >= 0 && sw !== lastSpacerWidth;
          lastComposerHeight = ch;
          lastSpacerWidth = sw;
          const moved = e.bounds.origin.y - lastSpacerTop;
          const scrolled = endAt(e.bounds.origin.y) - endAt(lastSpacerTop);
          const approxContentHeight = e.bounds.origin.y + e.bounds.size.height;
          lastSpacerTop = e.bounds.origin.y;
          const compensated = scrollCtrl.consumeEarlierPrepend(approxContentHeight);
          if (compensated !== null) {
            scrollRef?.scrollTo({ y: compensated, animated: false });
            return;
          }
          const { pendingReplyKey } = scrollCtrl.noteContentHeight(approxContentHeight);
          if (pendingReplyKey) void scroller.anchorReplyTop(pendingReplyKey);
          const resizing = untracked(panelResizing);
          const snap = scrollCtrl.snapshot();
          const inSight = moved !== 0 && Math.abs(moved) < paneHeight() / 2;
          if (
            !resizing &&
            snap.mode === "bottom" &&
            snap.pinned &&
            !snap.held &&
            !snap.userDragging &&
            inSight &&
            !composerResized &&
            !widthResized &&
            (answerSettling || isRunningNow())
          ) {
            scroller.followBottom(false);
            if (liveStreamText().length === 0) easePage(scrolled);
            return;
          }
          if (
            !resizing &&
            scrollCtrl.shouldFollowBottomLayout({
              running: isRunningNow(),
              composerResized,
              widthResized,
              mediaResized,
              moved,
            })
          ) {
            endFollower.schedule();
          }
        }}
      >
        <If when={connectionState() === "loading" && !bootstrapData()}>
          <LoadingLine testID="connecting" label={t("convPane.connecting")} />
        </If>

        <MainConversationSurface
          mode={surfaceMode}
          groupedOar={groupedOar}
          taskOrigin={taskOrigin}
          checkoutBranch={checkoutBranch}
          unechoedInputs={unechoedInputs}
          queuedOarInputs={queuedOarInputs}
          offlineWorkerMessages={offlineWorkerMessages}
          taskReplies={taskReplies}
          taskAccount={taskAccount}
          taskRequest={taskRequest}
          onQuoteSelection={(text) => handleQuoteSnippet({ msgId: "menu", text })}
          onRetryEarlier={() => triggerEarlierLoad(true)}
          onAssistantView={(key, view) => {
            if (view) assistantViews.set(key, view);
            else assistantViews.delete(key);
          }}
          chief={{
            switchMarksAfter,
            visibleMessages,
            allMessages: messages,
            queuedChiefIds,
            coordinatorWorkBefore,
            coordinatorWorkTrailing,
            startedTasks,
            reportedTasks,
            appsAfter,
            leadsOn,
            awaitedReply,
            chiefWorkState,
            asked,
            question,
            draft,
            onSecretView: (requestId, view) => {
              if (view) secretViews.set(requestId, view);
              else secretViews.delete(requestId);
              void placeSecret();
            },
            onMessageView: (messageId, view) => {
              if (view) messageViews.set(messageId, view);
              else messageViews.delete(messageId);
            },
            highlightedMessageId,
            offlineConversationMessages,
            thinkingAloud,
            holdStill,
            suggestedReplies,
            sendingReply: replyAction.pending,
            onPickSuggested: (index) => void sendSuggested(index),
          }}
        />

      </TranscriptList>
      <ConversationFind conversation={viewKeyOf(activeView())} blocks={findBlocks} onClose={focusComposer} />

      <If when={!helperView()}>
        <SelectionCommentOverlay area={{ left: sidebarOpen() ? sidebarLaidWidth() : 0, width: paneWidth() }} />

        <If when={starting() || (dockTransition.startLeaving() && Boolean(leavingStart()))}>
          <StartPage
            projectName={
              starting()
                ? activeView().kind === "project"
                  ? (currentProject()?.name ?? t("convPane.thisProjectFallback"))
                  : null
                : (leavingStart()?.projectName ?? null)
            }
            lift={starting() ? dockLift() : (leavingStart()?.lift ?? 0)}
            dockHeight={starting() ? composerHeight() : (leavingStart()?.dockHeight ?? composerHeight())}
            suggestions={
              starting()
                ? startSuggestions({
                    todos: activeTodos(),
                    projectId: activeView().kind === "project" ? (currentProject()?.id ?? null) : null,
                    hasRepo: Boolean(currentProject()?.repoKind || currentProject()?.githubRepo || currentProject()?.localPath),
                  })
                : (leavingStart()?.suggestions ?? [])
            }
            style={starting() ? undefined : dockTransition.startStyle()}
            onPick={(suggestion) => {
              if ("open" in suggestion) return openTask(suggestion.open);
              composer.setText(suggestion.prompt);
              draftManager.edit(currentDraftScope(), suggestion.prompt);
              focusComposer();
            }}
          />
        </If>
        <ComposerSuggestionPanel suggestions={suggestions} width={boxWidth()} bottom={dockLift() + composerHeight() + 2} room={paneHeight()} />
        <LatestButton
          shown={farFromLatest()}
          bottom={composerHeight() + 8}
          onPress={() => {
            scroller.jumpToLatest();
          }}
        >
          <If when={secretAbove() ? secretWanted() : null}>
            {(card) => (
              <FloatingSurface preset="capsule">
                <Button
                  testID="secret-jump"
                  onPress={() => void showSecret()}
                  class="h-[34px] flex-row items-center gap-2 rounded-full pl-3 pr-3.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Icon name="key" size={16} tone="fg" />
                  <Text class="text-[13px] text-foreground">{t("convPane.missingSecret", { title: secretTitle(card()) })}</Text>
                  <Icon name="arrow-up" size={12} tone="muted" />
                </Button>
              </FloatingSurface>
            )}
          </If>
        </LatestButton>
        <View
          onLayout={(e) => followDock(e.bounds.size.height)}
          style={{ position: "absolute", bottom: dockLift(), left: 0, right: 0, paddingBottom: isPhone && keyboardFrame().height === 0 && props.bottomInset ? props.bottomInset() + 10 : dockFoot(), pointerEvents: "box-none", ...dockTransition.dockStyle() }}
          class={`pt-1.5 gap-2 ${!isPhone && narrow() ? "px-2.5" : "px-4"}`}
        >
          <View
            class={`w-full self-center ${boxWidth()}`}
            onLayout={(e) => {
              const next = Math.round(e.bounds.size.width);
              if (next > 0 && untracked(composerWidth) !== next) composerWidth.set(next);
            }}
          >
            <If when={voice.fallback()}>
              {(fb) => (
                <View class="pb-2">
                  <VoiceFallbackNotice
                    fallback={fb()}
                    onUseSystem={voice.useSystemSpeech}
                    onCancel={voice.dismissFallback}
                  />
                </View>
              )}
            </If>
            <If when={cardShown()}>
              {(session) => (
                <Reveal open={question() !== null} onClosed={() => cardShown.set(null)}>
                  <View class="pb-2">
                    <QuestionPanel
                      session={session()}
                      live={activeQuestion() !== null && questionBridge.editingQuestion()}
                      composerFocused={questionBridge.editorFocused()}
                      chatHasDraft={questionBridge.chatHasDraft()}
                      hasQuestionDraft={questionBridge.hasQuestionDraft()}
                      inTaskView={surfaceMode() === "worker"}
                      queuedCount={queuedQuestionCount()}
                      onOpenTask={(todo) => openTask(todo)}
                      onReturnToOptions={questionBridge.blurEditor}
                      onActivateQuestionMode={questionBridge.activateQuestionMode}
                      onToggleCollapse={questionBridge.toggleMode}
                    />
                  </View>
                </Reveal>
              )}
            </If>
            <InlineErrorSlot testID="suggested-reply-error" compact class="mb-1.5" message={replyAction.error()} onRetry={() => lastSuggestedIndex !== null && void sendSuggested(lastSuggestedIndex)} onDismiss={replyAction.clearError} />
            <If
              when={isPhone && voice.active() && !talk.active()}
              else={
                isPhone ? (
                  <Each of={[questionBridge.editingQuestion() ? "question" : "chat"]} key={(slot) => slot}>
                    {(slot) =>
                      slot() === "question" && activeQuestion() ? (
                        <PhoneComposer
                          surfaceRef={(r) => { composerBarRef = r; }}
                          session={questionBridge.editor}
                          placeholder={questionBridge.placeholder()}
                          onPasteFiles={questionBridge.onPasteFiles}
                          canSend={false}
                          busy={activeQuestion()!.busy()}
                          running={false}
                          attachmentsCount={questionBridge.attachments().length}
                          hasQuote={false}
                          hasQuestion={true}
                          hideSend={true}
                          onSend={questionBridge.submitQuestion}
                          header={<QuestionComposerAttachments bridge={questionBridge} />}
                          leading={
                            <QuestionComposerLeading
                              bridge={questionBridge}
                              popupWidth={composerWidth()}
                              composerRef={() => composerBarRef}
                            />
                          }
                          collapsedControls={
                            <QuestionComposerControls
                              question={activeQuestion()!}
                              onAnswer={questionBridge.submitQuestion}
                            />
                          }
                          expandedControls={
                            <QuestionComposerControls
                              question={activeQuestion()!}
                              onAnswer={questionBridge.submitQuestion}
                            />
                          }
                        />
                      ) : (
                        <PhoneComposer
                          surfaceRef={(r) => { composerBarRef = r; }}
                          session={composer}
                          placeholder={composerPlaceholder()}
                          onPasteFiles={scopedComposer.onPasteFiles}
                          voice={voice}
                          talk={talk}
                          canTalk={canTalk()}
                          canSend={canSend()}
                          busy={sendingMessage()}
                          running={isRunningNow()}
                          attachmentsCount={scopedComposer.attachmentsCount()}
                          hasQuote={Boolean(quotedSnippet())}
                          hasQuestion={false}
                          commandActive={suggestions.activeKey() === "command"}
                          hideSend={false}
                          stopLabel={t("convPane.stopRun")}
                          onSend={() => void sendDraft()}
                          onStop={() => void stopActiveRun()}
                          header={<><ComposerQuoteChip /><If when={scopedComposer.attachmentsCount() > 0}><PendingAttachments files={scopedComposer.attachments()} scope={scopedComposer.scope()} /></If></>}
                          leading={<ComposerPlusMenu quiet={false} popupWidth={composerWidth()} composer={() => composerBarRef} leave={leaveVoice()} />}
                          collapsedControls={<ModelPickerPopover iconOnly notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} />}
                          expandedControls={<><ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} /><If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} cacheKey={activeView().kind === "worker" ? (currentTodo()?.oarSessionId ?? "") : (activeView().kind === "coordinator" ? (bootstrapData()?.coordinatorChief?.threadId ?? "") : (currentConversationId() ?? ""))} loadBreakdown={() => { const host = hostConfig(); const boot = bootstrapData(); if (!host || !boot) return Promise.resolve(null); if (activeView().kind === "worker") { const sid = currentTodo()?.oarSessionId; return sid ? fetchOarContextBreakdown(host, sid) : Promise.resolve(null); } const tid = activeView().kind === "coordinator" ? boot.coordinatorChief?.threadId : currentConversationId(); return tid ? fetchChiefContextBreakdown(host, boot.teamId, tid) : Promise.resolve(null); }} />}</If></>}
                        />
                      )
                    }
                  </Each>
                ) : (
                  <Each of={[questionBridge.editingQuestion() ? "question" : "chat"]} key={(slot) => slot}>
                    {(slot) =>
                      slot() === "question" && activeQuestion() ? (
                        <SharedComposerShell
                          testID="composer-bar"
                          inputTestID="question-input"
                          sendTestID="composer-send-btn"
                          surfaceRef={(r) => { composerBarRef = r; }}
                          session={questionBridge.editor}
                          placeholder={questionBridge.placeholder()}
                          onPasteFiles={questionBridge.onPasteFiles}
                          onFocusIn={questionBridge.onFocusIn}
                          onFocusOut={questionBridge.onFocusOut}
                          canSend={false}
                          busy={activeQuestion()!.busy()}
                          running={false}
                          singleRow={questionBridge.singleRow(composerWidth())}
                          hideSend={true}
                          onSend={questionBridge.submitQuestion}
                          header={<QuestionComposerAttachments bridge={questionBridge} />}
                          leading={
                            <QuestionComposerLeading
                              bridge={questionBridge}
                              popupWidth={composerWidth()}
                              composerRef={() => composerBarRef}
                            />
                          }
                          controls={
                            <QuestionComposerControls
                              question={activeQuestion()!}
                              onAnswer={questionBridge.submitQuestion}
                            />
                          }
                        />
                      ) : (
                        <SharedComposerShell
                          testID="composer-bar"
                          inputTestID="composer-input"
                          sendTestID="composer-send-btn"
                          stopTestID="composer-stop-btn"
                          micTestID="composer-mic-btn"
                          talkTestID="composer-talk-btn"
                          surfaceRef={(r) => { composerBarRef = r; }}
                          session={composer}
                          placeholder={composerPlaceholder()}
                          onPasteFiles={scopedComposer.onPasteFiles}
                          voice={voice}
                          talk={talk}
                          canTalk={canTalk()}
                          canSend={canSend()}
                          busy={sendingMessage()}
                          running={isRunningNow()}
                          singleRow={composerSingleRow()}
                          hideSend={false}
                          stopLabel={t("convPane.stopRun")}
                          onSend={() => void sendDraft()}
                          onQueueSend={() => void sendDraft("queue")}
                          onStop={() => void stopActiveRun()}
                          header={<><ComposerQuoteChip /><If when={scopedComposer.attachmentsCount() > 0}><PendingAttachments files={scopedComposer.attachments()} scope={scopedComposer.scope()} /></If></>}
                          leading={<ComposerPlusMenu quiet={false} popupWidth={composerWidth()} composer={() => composerBarRef} leave={leaveVoice()} />}
                          controls={<><ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} /><If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} cacheKey={activeView().kind === "worker" ? (currentTodo()?.oarSessionId ?? "") : (activeView().kind === "coordinator" ? (bootstrapData()?.coordinatorChief?.threadId ?? "") : (currentConversationId() ?? ""))} loadBreakdown={() => { const host = hostConfig(); const boot = bootstrapData(); if (!host || !boot) return Promise.resolve(null); if (activeView().kind === "worker") { const sid = currentTodo()?.oarSessionId; return sid ? fetchOarContextBreakdown(host, sid) : Promise.resolve(null); } const tid = activeView().kind === "coordinator" ? boot.coordinatorChief?.threadId : currentConversationId(); return tid ? fetchChiefContextBreakdown(host, boot.teamId, tid) : Promise.resolve(null); }} />}</If></>}
                        />
                      )
                    }
                  </Each>
                )
              }
            >
              <PhoneVoicePanel voice={voice} onSend={() => voice.finishAndSend(() => void sendDraft())} />
            </If>
          </View>
        </View>
      </If>
      <FileDropOverlay active={scopedComposer.fileDropActive()} />
    </View>
    </TranscriptQuoteContext.Provider>
  );
}
