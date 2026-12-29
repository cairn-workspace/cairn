import { clearHighlightedMessage, clearMessageJump, highlightedMessageId, pendingMessageJump } from "../lib/message-jump";
import { isPhone, dockFoot} from "../lib/phone";
import {
  cleanup,
  Clipboard,
  computed,
  createMotion,
  Easing,
  effect,
  keyboardFrame,
  reduceMotion,
  type ScrollEvent,
  type ScrollRef,
  signal,
  Text,
  View,
  type ViewRef,
  untracked,
} from "nsh";
import { t } from "../i18n";
import { type FindBlock, screensFromEnd } from "../lib/conversation-find";
import {
  accountSwitchedHeadline,
  compactionHeadline,
  extractAccountSwitchedNotice,
  extractCompactionNotice,
  extractMessageText,
  extractQuotaExhaustedNotice,
  isPureSystemNoise,
  isSubstantiveAssistantReply,
  phaseTone,
  quotaExhaustedHeadline,
} from "../lib/format";
import { markActiveShortcutTarget, registerShortcutTarget } from "../lib/window-shortcuts";
import { animateLayout } from "../lib/animate-layout";
import { parseSideChatCommand } from "../lib/btw-command";
import { composerNeedsTwoRows } from "../lib/composer-layout";
import {
  composerBottomControlsWidth,
  shouldRestoreClearedQuote,
  withOptionalQuote,
} from "../lib/composer-shared-behavior";
import { lastSentConversationText, lastSentOarText } from "../lib/composer-recall";
import { mentionsAsText } from "../lib/mentions";
import { drawnPagesOf } from "../lib/message-attachments";
import { consumeDirtyReplyContext } from "../lib/reply-ui/memory";
import { readableReply } from "../lib/reply-ui/readable";
import { isCardMessage } from "../lib/code-card";
import { questionCardOf } from "../lib/pending-question";
import { keyIn, waitingSecret, secretTitle} from "../lib/secret-card";
import {
  pendingQuestions,
  pendingQuestionsForTask,
  questionAttachmentsUncitedAcrossCard,
  questionTextWithInlineAttachments,
  quickAnswersOf,
  sameQuestionCard,
} from "../lib/pending-question";
import { type ThreadLine, threadTranscript } from "../lib/thread-steps";
import { placeReportedTasks } from "../lib/reported-tasks";
import { placeStartedTasks } from "../lib/started-tasks";
import { taskOriginConversation } from "../lib/task-origin";
import { resolveTaskAccountState } from "../lib/task-account";
import { createVoiceInput, type VoiceInput } from "../lib/voice-input";
import { createVoiceConversation, type VoiceConversation } from "../lib/voice-conversation";
import { createVoiceSounds } from "../lib/voice-sounds";
import { learnCorrections } from "../lib/voice-vocab";
import { openMacPermissionPane } from "../api/auth-and-machines";
import type { MessageArrival } from "../api/types";
import {
  createEndFollower,
  createTranscriptScrollState,
  endOffset,
  footUnderDock,
  latestTurnReplyKey,
  registerTranscriptMediaLoad,
} from "../lib/transcript-follow";
import { createTranscriptUserScrollHandlers, scrollReplyTopIntoView } from "../lib/transcript-pane";
import { TranscriptQuoteContext } from "../lib/transcript-quote";
import { registerTraceScrollHold } from "../lib/trace-scroll-hold";
import {
  groupOarRecords,
  isStoredCall,
  placeCoordinatorWork,
  taskCheckoutBranch,
  type TraceItem,
  visibleReply,
  type WorkStep,
} from "../lib/work-trace";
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
  openSideChatTab, appZoom, sidebarLaidWidth, sidebarOpen, uploadPastedFiles} from "../store/app-store";
import { LoadingLine } from "../ui/loading";
import { sidebarSlide } from "../ui/panel-slide";
import { REVEAL_MS, Reveal} from "../ui/reveal";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";
import { TopBarScroll } from "../ui/top-bar";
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
import { withLatinSpaces } from "../lib/task-standing";
import { ConversationFind, findBarRoom, isFindOpen, LatestButton, plainFindText } from "./ConversationFind";
import { drawnPages, replyFindBlocks, userFindBlock } from "./ConversationMessageParts";
import { createQuestionSession, QuestionPanel, type QuestionSession, QuestionActions} from "./QuestionPanel";
import { handKeyToCard } from "./SecretCard";
import { StartPage, startLift } from "./StartPage";
import { MEASURE } from "../ui/typography-tokens";
import { createScopedComposer } from "../lib/use-scoped-composer";
import { FileDropOverlay, fileDropActive } from "./FileDropOverlay";
import { liveQuickReplies } from "../../../../packages/shared/src/records/quick-replies";
import { ConversationChiefTranscript } from "./ConversationChiefTranscript";
import { ConversationOarTranscript } from "./ConversationOarTranscript";
import { Button } from "nsh/base";
import { startSuggestions } from "../lib/start-suggestions";
import { FloatingSurface } from "../ui/floating-primitives";
import { ContextRing } from "../ui/primitives";
import { openTask } from "../ui/task-menu";
import { Icon } from "../ui/icons";
import { PendingAttachments } from "./MessageAttachments";
import { limitSignIn } from "./TaskLimitNotice";
import { PhoneComposer } from "../mobile/PhoneComposer";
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
  const { composer, draftManager, currentDraftScope, sendAndEmpty } = createManagedComposer(
    () => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    () => {
      if (!untracked(voice.active) && !untracked(talk.active)) void sendDraft("queue");
    },
    () =>
      isOarView()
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
    reply: () => {
      const last = messages().findLast((m) => m.role === "assistant" && extractMessageText(visibleReply(m.content)).trim().length > 0);
      return last ? { id: last.id, text: extractMessageText(visibleReply(last.content)) } : null;
    },
    writing: liveStreamText,
    host: () => {
      const host = hostConfig();
      const teamId = bootstrapData()?.teamId;
      return host && teamId ? { host, teamId } : null;
    },
    onUnspoken: (why) => {
      const key =
        why === "stand-in"
          ? "voiceControls.talkStandIn"
          : why === "no-voice"
            ? "voiceControls.talkNoVoice"
            : "voiceControls.talkFailed";
      showToast(t(key), { tone: "warn" });
    },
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
    quiet: () => activeQuestion() !== null,
    pickModel: () => modelPickerOpen.set(true),
  });
  const composerWidth = signal(720);
  const scopedComposer = createScopedComposer({ fileDropSignal: fileDropActive });
  followArtifactNotes();
  followTaskApps();

  const switchMarksByAnchor = computed(() => {
    const key = viewKeyOf(activeView());
    const all = messages();
    const lastNonNoiseBefore = new Map<string, string | null>();
    let prevVisible: string | null = null;
    for (let i = 0; i < all.length; i++) {
      lastNonNoiseBefore.set(all[i].id, prevVisible);
      if (!isPureSystemNoise(all[i])) prevVisible = all[i].id;
    }
    const grouped = new Map<string | null, ReturnType<typeof modelSwitchMarks>>();
    for (const mark of modelSwitchMarks()) {
      if (mark.viewKey !== key) continue;
      const anchor = mark.afterMessageId === null
        ? null
        : (lastNonNoiseBefore.has(mark.afterMessageId)
          ? (!isPureSystemNoise(all.find((m) => m.id === mark.afterMessageId)!)
            ? mark.afterMessageId
            : lastNonNoiseBefore.get(mark.afterMessageId) ?? null)
          : null);
      const list = grouped.get(anchor);
      if (list) list.push(mark);
      else grouped.set(anchor, [mark]);
    }
    return grouped;
  });
  const emptySwitchMarks: ReturnType<typeof modelSwitchMarks> = [];
  const switchMarksAfter = (visibleId: string | null) => switchMarksByAnchor().get(visibleId) ?? emptySwitchMarks;

  const composerPlaceholder = () => {
    if (talk.active()) {
      if (talk.phase() === "speaking") {
        return talk.canCutIn()
          ? t("voiceControls.talkCutInPlaceholder")
          : t("voiceControls.talkButtonBreakInPlaceholder");
      }
      return talk.phase() === "listening" && voice.active() ? t("convPane.placeholderListening") : "";
    }
    if (voice.active()) return t("convPane.placeholderListening");
    if (activeQuestion()?.reviseLabel()) return t("convPane.placeholderRevise");
    const activeQ = activeQuestion();
    if (activeQ) {
      return activeQ.card.questions[activeQ.step()]!.options.length > 0
        ? t("convPane.placeholderQuestionOptions")
        : t("convPane.placeholderQuestion");
    }
    if (activeView().kind === "worker") {
      return narrow() ? t("convPane.placeholderWorkerCompact") : t("convPane.placeholderWorker");
    }
    return narrow() ? t("convPane.placeholderCompact") : t("convPane.placeholderDefault");
  };

  const canTalk = () => !activeQuestion() && !isRunningNow() && !canSend() && voice.available();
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
        question: activeQuestion(),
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
  let prevViewKey = "";
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  const farFromLatest = signal(false);
  const scrollCtrl = createTranscriptScrollState("bottom");
  const assistantViews = new Map<string, ViewRef>();
  let mediaResized = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  let mediaTimer: ReturnType<typeof setTimeout> | undefined;
  let replyAnchorTimer: ReturnType<typeof setTimeout> | undefined;
  const endFollower = createEndFollower(
    () => followBottom(false),
    () => {
      const snap = scrollCtrl.snapshot();
      return snap.mode === "bottom" && snap.pinned && !snap.held && !snap.userDragging;
    },
  );
  const cancelFollowTimers = () => {
    clearTimeout(settleTimer);
    clearTimeout(followTimer);
    endFollower.cancel();
  };
  const followBottom = (animated = false) => {
    scrollCtrl.noteProgrammaticScrollToEnd();
    scrollRef?.scrollToEnd({ animated });
  };
  const userScrollHandlers = createTranscriptUserScrollHandlers({
    ctrl: scrollCtrl,
    onCancelFollow: cancelFollowTimers,
  });
  cleanup(() => {
    cancelFollowTimers();
    clearTimeout(mediaTimer);
    clearTimeout(replyAnchorTimer);
  });
  let lastComposerHeight = 68;
  let lastSpacerWidth = -1;
  let lastSpacerTop = 0;
  let answerSettling = false;

  const isTopOfReplyMode = () => activeView().kind === "worker" || Boolean(helperView());

  const anchorReplyTop = async (replyKey: string) => {
    const snap = scrollCtrl.snapshot();
    const reachedTop = await scrollReplyTopIntoView({
      replyView: assistantViews.get(replyKey),
      scrollRef,
      lastOffsetY: snap.lastOffsetY,
      lastContentHeight: Math.max(snap.lastContentHeight, snap.measuredContentHeight),
      viewportHeight: snap.viewportHeight || paneHeight(),
      stillActive: () => {
        const cur = scrollCtrl.snapshot();
        return cur.pinned && !cur.held && cur.anchoredReplyKey === replyKey;
      },
      onBeforeScroll: (targetY) => scrollCtrl.noteProgrammaticScrollTo(targetY),
    });
    if (reachedTop && scrollCtrl.snapshot().anchoredReplyKey === replyKey) {
      scrollCtrl.markReplyAnchorSettled(true);
    }
  };

  const triggerEarlierLoad = (retry = false) => {
    if (!isOarView() || helperView()) return;
    if (!hasEarlierRecords() || earlierLoading() || (!retry && Boolean(earlierError()))) return;
    scrollCtrl.beginEarlierPrepend();
    void loadEarlierRecords().then((loaded) => {
      if (!loaded) scrollCtrl.cancelEarlierPrepend();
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
    return view ? groupOarRecords(view.records, view.session.status === "active") : [];
  });
  const isRunningNow = () =>
    workerRunning() || Boolean(activeRun() && (activeRun() as { phase?: string }).phase !== "holding_updates") || liveStreamText().length > 0 || liveStreamThinking();

  effect(() => {
    const v = activeView();
    const key =
      v.kind === "coordinator" ? "coord" : v.kind === "project" ? `p:${v.projectId}` : `w:${v.todoId}`;
    if (key === prevViewKey) return;
    prevViewKey = key;
    prevTailCount = 0;
    lastSpacerTop = 0;
    assistantViews.clear();
    cancelFollowTimers();
    clearTimeout(mediaTimer);
    clearTimeout(replyAnchorTimer);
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

  const sendingReply = signal(false);
  const runningStepId = () => {
    const run = activeRun();
    return run && typeof run === "object" && "stepId" in run && typeof (run as { stepId?: unknown }).stepId === "string"
      ? (run as { stepId: string }).stepId
      : null;
  };
  const suggestedReplies = computed(
    () => (activeView().kind === "worker" ? [] : liveQuickReplies(messages(), { running: isRunningNow(), runningStepId: runningStepId() })),
    {
      equals: (a, b) => a.join("\n") === b.join("\n"),
    },
  );
  const sendSuggested = async (index: number) => {
    const text = suggestedReplies()[index];
    if (!text || sendingReply()) return;
    sendingReply.set(true);
    await submitMessage(text, undefined, undefined, { includeComposerAttachments: false });
    sendingReply.set(false);
  };
  const onTranscriptScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
    if (secretWanted()) void placeSecret();
    const far = screensFromEnd({ offset: y, viewport: e.size.height, content: e.contentSize.height }) > 1;
    farFromLatest.set(far);
    const res = scrollCtrl.onScroll({
      offsetY: y,
      viewportHeight: e.size.height,
      contentHeight: e.contentSize.height,
      farFromLatest: far,
      hasEarlier: isOarView() && !helperView() && hasEarlierRecords(),
      earlierLoading: earlierLoading(),
      earlierError: Boolean(earlierError()),
      running: isRunningNow(),
    });
    if (res.cancelEndFollow) cancelFollowTimers();
    if (res.grewWhilePinnedBottom) followBottom(false);
    if (res.triggerAutoLoad) triggerEarlierLoad(false);
  };

  const holdStill = () => {
    scrollCtrl.onTraceHold();
    mediaResized = false;
    cancelFollowTimers();
    clearTimeout(mediaTimer);
    clearTimeout(replyAnchorTimer);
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
      const { shouldAnchorReplyTop } = scrollCtrl.onReplyKey(latestKey);
      if (shouldAnchorReplyTop && latestKey) {
        clearTimeout(replyAnchorTimer);
        replyAnchorTimer = setTimeout(() => void anchorReplyTop(latestKey), 60);
      } else if (
        !latestKey &&
        items.length > 0 &&
        scrollCtrl.snapshot().pinned &&
        !scrollCtrl.snapshot().held &&
        !scrollCtrl.snapshot().userDragging
      ) {
        clearTimeout(followTimer);
        followTimer = setTimeout(() => {
          const snap = scrollCtrl.snapshot();
          if (snap.pinned && !snap.held && !snap.userDragging && scrollCtrl.mode() === "top-of-reply") {
            followBottom(false);
          }
        }, 60);
      }
      return;
    }
    const count =
      messages().length + oarRecords().length + coordinatorRecords().length + modelSwitchMarks().length + unechoedInputs().length;
    const streaming = liveStreamText().length;
    if (count === 0 && streaming === 0) return;
    const isInitial = prevTailCount === 0;
    if (streaming > 0 || count > prevTailCount) answerSettling = false;
    prevTailCount = count + streaming;
    const snap = scrollCtrl.snapshot();
    if (!snap.pinned || snap.held || snap.userDragging) return;
    scrollCtrl.beginSettling();
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      scrollCtrl.clearSettling();
    }, 700);
    clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      const cur = scrollCtrl.snapshot();
      if (!cur.pinned || cur.held || cur.userDragging || cur.mode !== "bottom") return;
      followBottom(!isInitial && streaming === 0);
    }, 60);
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

  const placedWorkEqual = (
    a: ReturnType<typeof placeCoordinatorWork>["before"] extends Map<string, infer V> ? V : never,
    b: ReturnType<typeof placeCoordinatorWork>["before"] extends Map<string, infer V> ? V : never,
  ) =>
    a.key === b.key &&
    a.state === b.state &&
    a.durationMs === b.durationMs &&
    a.steps.length === b.steps.length &&
    a.steps.every((step, i) => {
      const other = b.steps[i];
      return (
        step.key === other.key &&
        step.status === other.status &&
        step.underway === other.underway &&
        step.durationMs === other.durationMs &&
        step.detail.length === other.detail.length
      );
    });
  const placedWorkMapEqual = (
    a: ReturnType<typeof placeCoordinatorWork>["before"],
    b: ReturnType<typeof placeCoordinatorWork>["before"],
  ) => {
    if (a.size !== b.size) return false;
    for (const [id, workA] of a) {
      const workB = b.get(id);
      if (!workB || !placedWorkEqual(workA, workB)) return false;
    }
    return true;
  };
  const nonNoiseMessages = computed(() => messages().filter((m) => !isPureSystemNoise(m)));
  const coordinatorRunning = () => isRunningNow() || liveActivity().length > 0;
  const coordinatorWork = computed(() =>
    placeCoordinatorWork(
      nonNoiseMessages(),
      coordinatorRecords(),
      coordinatorRunning(),
    ),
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
  const appsAfterByMessage = computed(() => {
    const { forReply, standaloneBefore } = reportedTasks();
    const last = new Map<string, string>();
    for (const m of messages()) for (const report of [...(forReply.get(m.id) ?? []), ...(standaloneBefore.get(m.id) ?? [])]) last.set(report.todoId, m.id);
    const byMessage = new Map<string, string[]>();
    for (const [todoId, messageId] of last) {
      const list = byMessage.get(messageId);
      if (list) list.push(todoId);
      else byMessage.set(messageId, [todoId]);
    }
    return byMessage;
  });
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
  const groupedOar = computed(() => groupOarRecords(oarRecords(), workerRunning()));
  const checkoutBranch = computed(() => taskCheckoutBranch(oarRecords()));
  const taskOrigin = computed(() =>
    activeView().kind === "worker" ? taskOriginConversation(currentTodo(), bootstrapData(), traceLocale()) : null,
  );

  const findBlocks = (): FindBlock[] => {
    if (isOarView()) {
      return groupedOar().flatMap((item) => {
        if (item.kind === "user") {
          return [
            userFindBlock(item.key, item.text),
            ...(item.briefing ? [userFindBlock(`${item.key}:briefing`, item.briefing)] : []),
          ];
        }
        return item.kind === "assistant" ? replyFindBlocks(item.key, item.text) : [];
      });
    }
    return visibleMessages().flatMap((m) => {
      if (m.role === "user") return [userFindBlock(m.id, extractMessageText(m.content))];
      const switched = extractAccountSwitchedNotice(m.content);
      if (switched) return replyFindBlocks(m.id, accountSwitchedHeadline(switched));
      const exhausted = extractQuotaExhaustedNotice(m.content);
      if (exhausted) return replyFindBlocks(m.id, quotaExhaustedHeadline(exhausted));
      const compaction = extractCompactionNotice(m.content);
      if (compaction) return replyFindBlocks(m.id, compactionHeadline());
      const asked = questionCardOf(m.content);
      if (asked) {
        const uncited = questionAttachmentsUncitedAcrossCard(asked);
        return asked.questions.map((q, idx) => ({
          key: `question-${asked.requestId}-${idx}`,
          text: plainFindText(
            withLatinSpaces(questionTextWithInlineAttachments(q.question, idx === 0 ? uncited : [])),
          ),
        }));
      }
      return isCardMessage(m.content) ? [] : replyFindBlocks(m.id, extractMessageText(visibleReply(m.content)));
    });
  };

  readLines = () =>
    isOarView()
      ? groupedOar().flatMap((item): ThreadLine[] => {
          if (item.kind === "user") {
            const body = mentionsAsText(item.text);
            return [{ from: "owner", text: item.briefing ? `${body}\n\n${item.briefing}`.trim() : body }];
          }
          return item.kind === "assistant" ? [{ from: "agent", text: readableReply(item.text) }] : [];
        })
      : visibleMessages().flatMap((m): ThreadLine[] => {
          if (m.role === "user") return [{ from: "owner", text: mentionsAsText(extractMessageText(m.content)) }];
          const switched = extractAccountSwitchedNotice(m.content);
          if (switched) return [{ from: "agent", text: accountSwitchedHeadline(switched) }];
          const exhausted = extractQuotaExhaustedNotice(m.content);
          if (exhausted) return [{ from: "agent", text: quotaExhaustedHeadline(exhausted) }];
          const compaction = extractCompactionNotice(m.content);
          if (compaction) return [{ from: "agent", text: compactionHeadline() }];
          return isCardMessage(m.content) ? [] : [{ from: "agent", text: readableReply(extractMessageText(visibleReply(m.content))) }];
        });

  const taskRequest = () => (currentTodo()?.spec ?? "").trim();
  effect(() => {
    const id = currentTodo()?.id;
    if (id !== undefined) void ensureTodoDetail(id);
  });
  const isOarView = () => activeView().kind === "worker" && Boolean(currentTodo()?.oarSessionId);

  const taskReplies = computed(() => (isOarView() ? groupedOar().flatMap((item) => (item.kind === "assistant" ? [item.text] : [])) : []));
  effect(() => {
    const next = drawnPagesOf(
      isOarView()
        ? taskReplies()
        : (readLines?.() ?? []).flatMap((line) => (line.from === "agent" ? [line.text] : [])),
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
    if (isOarView()) {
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
    const quick = !isOarView() && !found.card.merge && quickAnswersOf(found.card) !== null;
    return {
      session: createQuestionSession(
        readCard,
        (answers) => answerQuestion(found.card.requestId, answers, found.threadId),
        () => dismissQuestion(found.card.requestId, found.threadId),
        { onStartRevise: () => focusComposer(), readDraft: () => untracked(draft) },
      ),
      quick,
    };
  });
  const secretWanted = computed(() => (isOarView() ? null : waitingSecret(messages())), {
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
    const before = endAt(lastSpacerTop);
    if (untracked(composerHeight) !== height) composerHeight.set(height);
    const snap = scrollCtrl.snapshot();
    if (cardShown() && snap.pinned && !snap.held && !snap.userDragging) easePage(endAt(lastSpacerTop) - before);
  };
  effect(() => {
    const session = question();
    if (session && untracked(cardShown) !== session) {
      queueMicrotask(() => {
        if (untracked(question) === session) cardShown.set(session);
      });
    }
  });
  const answerWithDraft = (session: QuestionSession) => {
    if (session.submit(draft())) {
      composer.setText("");
      void draftManager.clear(currentDraftScope());
    }
  };

  const sendDraft = async (mode?: MessageArrival) => {
    const waiting = asked();
    if (waiting && (!waiting.quick ? !waiting.session.collapsed() : canSend())) {
      answerWithDraft(waiting.session);
      return;
    }
    if (!canSend() || sendingMessage() || keptFromSending()) return;
    const deferQuestions = Boolean(question()?.collapsed());
    const quote = quotedSnippet();
    const words = draft();
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      await sendAndEmpty(() =>
        openSideChatTab({ initialPrompt: sideChat.question, scope: currentDraftScope() }),
      );
      return;
    }
    const lastVoice = voice.consumeLastVoiceText();
    if (lastVoice) learnCorrections(lastVoice, words);
    const replyState = consumeDirtyReplyContext(currentDraftScope());
    const body = withOptionalQuote(quote?.text, words);
    const defaultArrival: MessageArrival = activeView().kind === "worker" ? "steer" : "interrupt";
    const arrival: MessageArrival | undefined = isRunningNow() ? (mode ?? defaultArrival) : undefined;
    scrollCtrl.onSend();
    if (quote) quotedSnippet.set(null);
    if (starting()) animateLayout("dock");
    const sent = await sendAndEmpty(() =>
      submitMessage(body, arrival, replyState, deferQuestions ? { deferQuestions: true } : undefined),
    );
    if (quote && shouldRestoreClearedQuote({ ok: sent, currentQuotePresent: Boolean(quotedSnippet()) }))
      quotedSnippet.set(quote);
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
  const overlayOpen = () => Boolean(blockingOverlayOpen() || activeQuestion() !== null);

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
      isComposerFocused: () => isComposerFocused(),
      focusComposer,
      appendText: appendToComposer,
      pasteFiles: (paste) => uploadPastedFiles(paste),
      activeQuestion: () =>
        toWindowQuestionControls(activeQuestion(), draft(), () => composer.editor.blur(), answerWithDraft),
    }),
  );

  return (
    <TranscriptQuoteContext.Provider value={{ onQuote: handleQuoteSnippet }}>
    <View
      testID="conversation-pane"
      focusable
      onFocus={() => markActiveShortcutTarget("conversation")}
      onFileDragEnter={scopedComposer.onFileDragEnter}
      onFileDragLeave={scopedComposer.onFileDragLeave}
      onFileDrop={scopedComposer.onFileDrop}
      class={`flex-1 bg-background ${sidebarSlide.arriving() ? "" : "overflow-hidden"}`}
      onLayout={(e) => {
        if (untracked(paneWidth) !== e.bounds.size.width) paneWidth.set(e.bounds.size.width);
        if (untracked(paneHeight) !== e.bounds.size.height) paneHeight.set(e.bounds.size.height);
        scrollCtrl.noteViewportHeight(e.bounds.size.height);
      }}
    >
      <ConversationTopBar title={headerTitle} onCopyConversation={copyConversation} />

      <TopBarScroll
        testID="conversation-scroll"
        surface="background"
        foot={starting() || helperView() ? undefined : composerHeight()}
        ref={(ref) => {
          scrollRef = ref;
        }}
        onScroll={onTranscriptScroll}
        onWheel={userScrollHandlers.onWheel}
        onScrollBarDrag={userScrollHandlers.onScrollBarDrag}
        onScrollDragStart={userScrollHandlers.onScrollDragStart}
        onScrollDragEnd={userScrollHandlers.onScrollDragEnd}
        contentClass={`w-full ${MEASURE.conversation} self-center ${isPhone ? "px-4" : "px-10"} pb-5 gap-7`}
        contentStyle={{ ...follow.style, paddingTop: 24 + findBarRoom() }}
        style={stageMotion.style}
      >
        <If when={connectionState() === "loading" && !bootstrapData()}>
          <LoadingLine testID="connecting" label={t("convPane.connecting")} />
        </If>

        <ConversationOarTranscript
          isOarView={isOarView}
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
        />

        <ConversationChiefTranscript
          isOarView={isOarView}
          switchMarksAfter={switchMarksAfter}
          visibleMessages={visibleMessages}
          queuedChiefIds={queuedChiefIds}
          coordinatorWorkBefore={coordinatorWorkBefore}
          coordinatorWorkTrailing={coordinatorWorkTrailing}
          startedTasks={startedTasks}
          reportedTasks={reportedTasks}
          appsAfter={appsAfter}
          leadsOn={leadsOn}
          awaitedReply={awaitedReply}
          chiefWorkState={chiefWorkState}
          asked={asked}
          question={question}
          draft={draft}
          onSecretView={(requestId, view) => {
            if (view) secretViews.set(requestId, view);
            else secretViews.delete(requestId);
            void placeSecret();
          }}
          onMessageView={(messageId, view) => {
            if (view) messageViews.set(messageId, view);
            else messageViews.delete(messageId);
          }}
          highlightedMessageId={highlightedMessageId}
          offlineConversationMessages={offlineConversationMessages}
          thinkingAloud={thinkingAloud}
          holdStill={holdStill}
          suggestedReplies={suggestedReplies}
          sendingReply={sendingReply}
          onPickSuggested={(index) => void sendSuggested(index)}
        />

        <View
          onLayout={(e) => {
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
            if (pendingReplyKey) void anchorReplyTop(pendingReplyKey);
            const snap = scrollCtrl.snapshot();
            const inSight = moved !== 0 && Math.abs(moved) < paneHeight() / 2;
            if (
              snap.mode === "bottom" &&
              snap.pinned &&
              !snap.held &&
              !snap.userDragging &&
              inSight &&
              !composerResized &&
              !widthResized &&
              (answerSettling || isRunningNow())
            ) {
              followBottom(false);
              if (liveStreamText().length === 0) easePage(scrolled);
              return;
            }
            if (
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
          onPress={() => {
            if (!overlayOpen() && !selectionQuote()) focusComposer();
          }}
          style={{ height: footUnderDock(composerHeight()) }}
        />
      </TopBarScroll>
      <ConversationFind conversation={viewKeyOf(activeView())} blocks={findBlocks} onClose={focusComposer} />

      <If when={!helperView()}>
        <SelectionCommentOverlay area={{ left: sidebarOpen() ? sidebarLaidWidth() : 0, width: paneWidth() }} />

        <If when={starting()}>
          <StartPage
            projectName={activeView().kind === "project" ? (currentProject()?.name ?? t("convPane.thisProjectFallback")) : null}
            lift={dockLift()}
            dockHeight={composerHeight()}
            suggestions={startSuggestions({
              todos: activeTodos(),
              projectId: activeView().kind === "project" ? (currentProject()?.id ?? null) : null,
              hasRepo: Boolean(currentProject()?.repoKind || currentProject()?.githubRepo || currentProject()?.localPath),
            })}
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
            scrollCtrl.onJumpToLatest();
            farFromLatest.set(false);
            followBottom(true);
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
          style={{ position: "absolute", bottom: dockLift(), left: 0, right: 0, paddingBottom: isPhone && keyboardFrame().height === 0 && props.bottomInset ? props.bottomInset() + 10 : dockFoot(), pointerEvents: "box-none" }}
          class={`pt-1.5 gap-2 ${!isPhone && narrow() ? "px-2.5" : "px-4"}`}
        >
          <View
            class={`w-full self-center ${boxWidth()}`}
            onLayout={(e) => { if (untracked(composerWidth) !== e.bounds.size.width) composerWidth.set(e.bounds.size.width); }}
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
                      typing={draft().trim().length > 0}
                      composerFocused={composer.editor.isFocused}
                      live={activeQuestion() !== null}
                      inTaskView={isOarView()}
                      queuedCount={queuedQuestionCount()}
                      onOpenTask={(todo) => openTask(todo)}
                      onAnswer={() => answerWithDraft(session())}
                      onReturnToOptions={() => composer.editor.blur()}
                    />
                  </View>
                </Reveal>
              )}
            </If>
            <If
              when={isPhone && voice.active() && !talk.active()}
              else={
                isPhone ? (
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
                    hasQuestion={activeQuestion() !== null}
                    commandActive={suggestions.activeKey() === "command"}
                    hideSend={activeQuestion() !== null}
                    stopLabel={t("convPane.stopRun")}
                    onSend={() => void sendDraft()}
                    onStop={() => void stopActiveRun()}
                    header={<><ComposerQuoteChip /><If when={scopedComposer.attachmentsCount() > 0}><PendingAttachments files={scopedComposer.attachments()} scope={scopedComposer.scope()} /></If></>}
                    leading={<ComposerPlusMenu quiet={activeQuestion() !== null} popupWidth={composerWidth()} composer={() => composerBarRef} leave={leaveVoice()} />}
                    collapsedControls={<If when={!activeQuestion()}><ModelPickerPopover iconOnly notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} /></If>}
                    expandedControls={<If when={!activeQuestion()}><ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} /><If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} />}</If></If>}
                    trailing={<If when={activeQuestion()}>{(session) => <QuestionActions session={session()} onAnswer={() => answerWithDraft(session())} />}</If>}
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
                    hideSend={activeQuestion() !== null}
                    stopLabel={t("convPane.stopRun")}
                    onSend={() => void sendDraft()}
                    onStop={() => void stopActiveRun()}
                    header={<><ComposerQuoteChip /><If when={scopedComposer.attachmentsCount() > 0}><PendingAttachments files={scopedComposer.attachments()} scope={scopedComposer.scope()} /></If></>}
                    leading={<ComposerPlusMenu quiet={activeQuestion() !== null} popupWidth={composerWidth()} composer={() => composerBarRef} leave={leaveVoice()} />}
                    controls={<If when={!activeQuestion()}><ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} /><If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} />}</If></If>}
                    trailing={<If when={activeQuestion()}>{(session) => <QuestionActions session={session()} onAnswer={() => answerWithDraft(session())} />}</If>}
                  />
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
