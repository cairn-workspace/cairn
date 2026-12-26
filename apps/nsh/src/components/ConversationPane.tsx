import { dockFoot, isPhone } from "../lib/phone";
import {
  cleanup,
  Clipboard,
  computed,
  createMotion,
  Easing,
  effect,
  reduceMotion,
  type ScrollEvent,
  type ScrollRef,
  signal,
  Text,
  View,
  type ViewRef,
  untracked,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { type FindBlock, screensFromEnd } from "../lib/conversation-find";
import {
  accountSwitchedHeadline,
  extractAccountSwitchedNotice,
  extractMessageText,
  extractQuotaExhaustedNotice,
  extractRunnerOfflineNotice,
  isPureSystemNoise,
  isSubstantiveAssistantReply,
  phaseTone,
  quotaExhaustedHeadline,
  turnFailureOf,
} from "../lib/format";
import { isGroupedUserPair, shouldShowTimeDivider } from "../lib/message-grouping";
import { handleTypeToFocus } from "../lib/type-to-focus";
import { animateLayout } from "../lib/animate-layout";
import { parseSideChatCommand } from "../lib/btw-command";
import { composerNeedsTwoRows, mainComposerControlsWidth } from "../lib/composer-layout";
import { mentionsAsText } from "../lib/mentions";
import { drawnPagesOf } from "../lib/message-attachments";
import { consumeDirtyReplyContext } from "../lib/reply-ui/memory";
import { readableReply } from "../lib/reply-ui/readable";
import { codeCardOf, isCardMessage, projectCreateCardOf } from "../lib/code-card";
import { keyIn, secretCardOf, secretTitle, waitingSecret } from "../lib/secret-card";
import { takeoverCardOf } from "../lib/takeover-card";
import { firstPendingQuestion, quickAnswersOf, questionCardOf, settledCard } from "../lib/pending-question";
import { startSuggestions } from "../lib/start-suggestions";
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
import { createEndFollower, endInView, endOffset, footUnderDock, keepsHold, shouldFollowLayout, staysPinned } from "../lib/transcript-follow";
import { registerTraceScrollHold } from "../lib/trace-scroll-hold";
import {
  extractMessageWorkSteps,
  groupOarRecords,
  isStoredCall,
  messageDuration,
  placeCoordinatorWork,
  taskCheckoutBranch,
  type TraceItem,
  visibleReply,
  type WorkStep,
} from "../lib/work-trace";
import {
  activeRun, activeTodos, activeView, appZoom, artifacts, bootstrapData, traceLocale,
  connectionState, conversationContext, coordinatorRecords, currentConversationId, currentModelMeta, currentOarSession, currentProject, currentTodo,
  earlierLoading, followTaskSteps, hasEarlierRecords, helperView, liveActivity, liveStreamText, liveStreamThinking,
  loadCurrentMessages, loadEarlierRecords, messages, messagesError, messagesKept, messagesLoading,
  modelSwitchMarks,
  oarError,
  oarLoading,
  oarReconnecting,
  oarRecords,
  openNativeMenu,
  openSideChatTab,
  followArtifactNotes,
  followTaskApps,
  pendingAttachments,
  pendingInputs,
  quotedSnippet,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  sendingMessage,
  serverAccountHost,
  showToast,
  sidebarLaidWidth,
  sidebarOpen,
  sendQueuedChiefMessage,
  sendQueuedOarInput,
  stopActiveRun,
  submitMessage,
  withdrawQueuedChiefMessage,
  outboxForConversation,
  outboxForWorker,
  retryOfflineMessage,
  withdrawOfflineMessage,
  withdrawQueuedOarInput,
  uploadDroppedUris,
  uploadPastedFiles,
  viewKeyOf,
  hostConfig,
  mediaViewer,
  onboardingOpen,
  searchOpen,
  settingsOpen,
  settledQuestions,
  ensureTodoDetail,
} from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { LoadingLine, ShimmerText, SkeletonMessages } from "../ui/loading";
import { sidebarSlide } from "../ui/panel-slide";
import { ContextRing } from "../ui/primitives";
import { Arriving, REVEAL_MS, Reveal } from "../ui/reveal";
import { NoticeCard } from "../ui/notice-card";
import { openTask } from "../ui/task-menu";
import { Icon } from "../ui/icons";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";
import { TopBarScroll } from "../ui/top-bar";
import {
  appendToComposer,
  ComposerQuoteChip,
  createManagedComposer,
  focusComposer,
  isComposerFocused,
  ModelPickerPopover,
  modelPickerOpen,
  SelectionCommentOverlay,
} from "./ConversationComposer";
import { ComposerPlusMenu, ConversationTopBar, HelperTrace } from "./ConversationMenus";
import { ComposerSuggestionPanel, createComposerSuggestions } from "./ComposerSuggestions";
import { ConversationFind, findBarRoom, isFindOpen, LatestButton } from "./ConversationFind";
import {
  AssistantReply,
  LiveReply,
  drawnPages,
  replyFindBlocks,
  userFindBlock,
  CoordinatorWork,
  ModelSwitchDivider,
  OarRecordRow,
  RunnerOfflineNoticeCard,
  TurnFailureRow,
} from "./ConversationMessageParts";
import { MachineHandoffBanner } from "./MachineHandoffBanner";
import { AccountSwitchedDivider, QuotaExhaustedDivider } from "./QuotaRecapDivider";
import { PendingAttachments, UserBubble } from "./MessageAttachments";
import { OfflineOutboxList } from "./OfflineOutboxList";
import {
  createQuestionSession,
  QuestionActions,
  QuestionInConversation,
  QuestionPanel,
  type QuestionSession,
} from "./QuestionPanel";
import { CodeCard } from "./CodeCard";
import { CreateProjectCard } from "./CreateProjectCard";
import { handKeyToCard, SecretCard } from "./SecretCard";
import { TakeoverCard } from "./TakeoverCard";
import { StartPage, startLift } from "./StartPage";
import { TaskAppCards } from "./TaskApp";
import { TaskPages } from "./TaskPages";
import { limitSignIn, TaskLimitNotice } from "./TaskLimitNotice";
import { preparingLabel } from "../lib/task-standing";
import { HoldingWorkTrace } from "./HoldingUpdatesIndicator";
import { ReportedTaskGroup } from "./ReportedTaskGroup";
import { TaskGroup } from "./TaskGroup";
import { QueuedOarInputsList, TaskBeforeLogSection, TaskBranchAndPending, TaskFirstRequestMeta } from "./TaskOriginLink";
import { PhoneVoicePanel } from "./PhoneVoicePanel";
import { SharedComposerShell } from "./SharedComposerShell";
import { effortDisplayLabel } from "./ModelPickerControl";
import { VoiceFallbackNotice } from "./VoiceControls";
import { TraceReconnecting, traceText, WorkTraceDisclosure } from "./WorkTrace";
import { READING, TEXT_SELECTION_CLASS } from "../ui/surface-tokens";
import { TimeDivider } from "../ui/time-divider";
import { MEASURE } from "../ui/typography-tokens";
import { FileDropOverlay, fileDropActive } from "./FileDropOverlay";
import { OwnBrowserSetupPanel } from "./OwnBrowserSetupCard";
import { ReplyChips } from "../ui/reply-chips";
import { liveQuickReplies } from "../../../../packages/shared/src/records/quick-replies";
import { imageFileNameOf, LOCAL_IMAGE, readReply } from "../lib/message-attachments";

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

export function ConversationPane() {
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
    quiet: () => question() !== null,
    pickModel: () => modelPickerOpen.set(true),
  });
  const composerWidth = signal(720);
  followArtifactNotes();
  followTaskApps();
  let composerBarRef: ViewRef | undefined;

  const switchMarksAfter = (visibleId: string | null) => {
    const key = viewKeyOf(activeView());
    const all = messages();
    const anchorOf = (afterId: string | null) => {
      const end = afterId === null ? -1 : all.findIndex((m) => m.id === afterId);
      for (let i = end; i >= 0; i--) if (!isPureSystemNoise(all[i])) return all[i].id;
      return null;
    };
    return modelSwitchMarks().filter((m) => m.viewKey === key && anchorOf(m.afterMessageId) === visibleId);
  };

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
    if (question()) {
      return question()!.card.questions[question()!.step()]!.options.length > 0
        ? t("convPane.placeholderQuestionOptions")
        : t("convPane.placeholderQuestion");
    }
    return narrow() ? t("convPane.placeholderCompact") : t("convPane.placeholderDefault");
  };

  const canTalk = () => !question() && !isRunningNow() && !canSend() && voice.available();
  const leaveVoice = () =>
    talk.active() ? { id: "talk-end", label: t("voiceControls.talkEnd"), onPress: talk.end } : null;

  const boxWidth = () => (starting() ? MEASURE.startComposer : MEASURE.composer);
  const composerSingleRow = () =>
    !composerNeedsTwoRows({
      draft: mentionsAsText(draft()),
      placeholder: composerPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: mainComposerControlsWidth({
        hasContextRing: Boolean(conversationContext()),
        hasVoiceButton: voice.available(),
        question: question() ? { canDismiss: question()!.canDismiss() } : null,
        modelLabel: selectedModelLabel() || t("modelPicker.emptyDefault"),
        effortLabel: selectedModelChoice()
          ? effortDisplayLabel(selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null)
          : "",
      }),
      attachments: pendingAttachments().length + (quotedSnippet() ? 1 : 0),
      voiceActive: voice.active() || talk.active(),
    });

  let scrollRef: ScrollRef | undefined;
  const stageMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let prevViewKey = "";
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  const farFromLatest = signal(false);
  let pinned = true;
  let settling = false;
  let held = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = { y: 0, height: 0 };
  const endFollower = createEndFollower(
    () => scrollRef?.scrollToEnd({ animated: false }),
    () => pinned && !held,
  );
  cleanup(() => {
    clearTimeout(settleTimer);
    clearTimeout(followTimer);
    endFollower.cancel();
  });
  let lastComposerHeight = 68;
  let lastSpacerWidth = -1;
  let lastSpacerTop = 0;
  let answerSettling = false;

  const workerRunning = () =>
    activeView().kind === "worker" &&
    Boolean(currentTodo()?.oarSessionId) &&
    phaseTone(currentTodo()?.phase) === "running";
  const unechoedInputs = () =>
    pendingInputs().filter((p) => p.sessionId === currentTodo()?.oarSessionId);
  const offlineWorkerMessages = () => outboxForWorker(hostConfig(), currentTodo()?.id ?? null);
  const offlineConversationMessages = () => {
    const view = activeView();
    if (view.kind === "worker") return [];
    const teamId = bootstrapData()?.teamId ?? null;
    const projectId = view.kind === "project" ? view.projectId : null;
    return outboxForConversation(hostConfig(), currentConversationId() ?? null, projectId, teamId);
  };
  const queuedOarInputs = () => {
    const sid = currentTodo()?.oarSessionId;
    const session = currentOarSession();
    return sid && session?.id === sid ? (session.queuedInputs ?? []) : [];
  };
  const queuedChiefIds = () => {
    const convId = currentConversationId();
    if (!convId) return new Set<string>();
    const thread = bootstrapData()?.chiefThreads.find((t) => t.id === convId);
    return new Set((thread?.pending ?? []).filter((p) => p.state === "queued" || p.state === "held").map((p) => p.messageId));
  };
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
    clearTimeout(followTimer);
    endFollower.cancel();
    pinned = true;
    held = false;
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

  effect(() => {
    if (question() !== null && untracked(draft).trim().length === 0) {
      composer.editor.blur();
    }
  });

  const sendingReply = signal(false);
  const suggestedReplies = computed(() => (activeView().kind === "worker" ? [] : liveQuickReplies(messages(), { running: isRunningNow() })), {
    equals: (a, b) => a.join("\n") === b.join("\n"),
  });
  const sendSuggested = async (index: number) => {
    const text = suggestedReplies()[index];
    if (!text || sendingReply()) return;
    sendingReply.set(true);
    await submitMessage(text);
    sendingReply.set(false);
  };
  const onTranscriptScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
    if (secretWanted()) void placeSecret();
    farFromLatest.set(screensFromEnd({ offset: y, viewport: e.size.height, content: e.contentSize.height }) > 1);
    const atEnd = endInView({ offset: y, viewport: e.size.height, content: e.contentSize.height });
    if (atEnd === null) return;
    held = keepsHold(held, { atEnd, moved: y - lastScroll.y });
    const now = { y, height: e.contentSize.height };
    const grew = now.height > lastScroll.height;
    pinned = !held && staysPinned(pinned, atEnd, lastScroll, now);
    lastScroll = now;
    if (!pinned || atEnd) {
      settling = false;
      if (!pinned) endFollower.cancel();
    }
    else if (grew && !settling && isRunningNow()) scrollRef?.scrollToEnd({ animated: false });
  };

  const holdStill = () => {
    held = true;
    pinned = false;
    settling = false;
    clearTimeout(settleTimer);
    clearTimeout(followTimer);
    endFollower.cancel();
  };
  cleanup(registerTraceScrollHold(holdStill));

  effect(() => {
    const view = helperView();
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevTailCount = 0;
      pinned = true;
      held = false;
    }
    const count = view
      ? view.records.length
      : messages().length + oarRecords().length + coordinatorRecords().length + modelSwitchMarks().length + unechoedInputs().length;
    const streaming = liveStreamText().length;
    if (count === 0 && streaming === 0) return;
    const isInitial = prevTailCount === 0;
    if (streaming > 0 || count > prevTailCount) answerSettling = false;
    prevTailCount = count + streaming;
    if (!pinned || held) return;
    settling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settling = false;
    }, 700);
    clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      if (!pinned || held) return;
      scrollRef?.scrollToEnd({ animated: !isInitial && streaming === 0 });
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

  const coordinatorRunning = () => isRunningNow() || liveActivity().length > 0;
  const coordinatorWork = computed(() =>
    placeCoordinatorWork(
      messages().filter((m) => !isPureSystemNoise(m)),
      coordinatorRecords(),
      coordinatorRunning(),
    ),
  );
  const startedTasks = computed(() =>
    placeStartedTasks(messages().filter((m) => !isPureSystemNoise(m)), activeTodos(), coordinatorWork().folded),
  );
  const reportedTasks = computed(() =>
    placeReportedTasks(
      messages().filter((m) => !isPureSystemNoise(m)),
      coordinatorWork().folded,
      (m) => isSubstantiveAssistantReply(m, extractMessageText(visibleReply(m.content))),
    ),
  );
  const appsAfter = computed(() => {
    const { forReply, standaloneBefore } = reportedTasks();
    const last = new Map<string, string>();
    for (const m of messages()) for (const report of [...(forReply.get(m.id) ?? []), ...(standaloneBefore.get(m.id) ?? [])]) last.set(report.todoId, m.id);
    return (id: string) => [...last].flatMap(([todoId, messageId]) => (messageId === id ? [todoId] : []));
  });
  const leadsOn = (id: string) => {
    const shown = visibleMessages();
    const next = shown[shown.findIndex((m) => m.id === id) + 1];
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
  const coveredSince = () => coordinatorRecords()[0]?.at ?? Number.POSITIVE_INFINITY;
  const visibleMessages = () =>
    messages().filter(
      (m) =>
        !isPureSystemNoise(m) &&
        !startedTasks().calls.has(m.id) &&
        !reportedTasks().ids.has(m.id) &&
        !coordinatorWork().folded.has(m.id) &&
        !(isStoredCall(m) && new Date(m.createdAt ?? 0).getTime() >= coveredSince()),
    );
  const awaitedReply = computed(() => {
    const last = visibleMessages().findLast((message) => message.role === "user" || extractMessageText(visibleReply(message.content)).length > 0);
    return last && last.role !== "user" ? last.id : null;
  });
  const chiefWorkState = (id: string, steps: WorkStep[]): TraceItem["state"] => {
    if (steps.some((s) => s.status === "stopped")) return "stopped";
    if (visibleMessages().at(-1)?.id === id && isRunningNow()) return "active";
    return undefined;
  };
  const groupedOar = () => groupOarRecords(oarRecords(), workerRunning());
  const checkoutBranch = () => taskCheckoutBranch(oarRecords());
  const taskOrigin = () => (activeView().kind === "worker" ? taskOriginConversation(currentTodo(), bootstrapData(), traceLocale()) : null);

  const findBlocks = (): FindBlock[] => {
    if (isOarView()) {
      return groupedOar().flatMap((item) => {
        if (item.kind === "user") return [userFindBlock(item.key, item.text)];
        return item.kind === "assistant" ? replyFindBlocks(item.key, item.text) : [];
      });
    }
    return visibleMessages().flatMap((m) => {
      if (m.role === "user") return [userFindBlock(m.id, extractMessageText(m.content))];
      const switched = extractAccountSwitchedNotice(m.content);
      if (switched) return replyFindBlocks(m.id, accountSwitchedHeadline(switched));
      const exhausted = extractQuotaExhaustedNotice(m.content);
      if (exhausted) return replyFindBlocks(m.id, quotaExhaustedHeadline(exhausted));
      return isCardMessage(m.content) ? [] : replyFindBlocks(m.id, extractMessageText(visibleReply(m.content)));
    });
  };

  readLines = () =>
    isOarView()
      ? groupedOar().flatMap((item): ThreadLine[] => {
          if (item.kind === "user") return [{ from: "owner", text: mentionsAsText(item.text) }];
          return item.kind === "assistant" ? [{ from: "agent", text: readableReply(item.text) }] : [];
        })
      : visibleMessages().flatMap((m): ThreadLine[] => {
          if (m.role === "user") return [{ from: "owner", text: mentionsAsText(extractMessageText(m.content)) }];
          const switched = extractAccountSwitchedNotice(m.content);
          if (switched) return [{ from: "agent", text: accountSwitchedHeadline(switched) }];
          const exhausted = extractQuotaExhaustedNotice(m.content);
          if (exhausted) return [{ from: "agent", text: quotaExhaustedHeadline(exhausted) }];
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
    const said = (readLines?.() ?? []).flatMap((line) => (line.from === "agent" ? [line.text] : []));
    drawnPages.set(drawnPagesOf(isOarView() ? taskReplies() : said));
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
  const canSend = () =>
    draft().trim().length > 0 ||
    pendingAttachments().some((a) => !a.uploading && !a.error && Boolean(a.token));

  const pendingCard = computed(() => (isOarView() ? null : firstPendingQuestion(messages(), settledQuestions())), {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const asked = computed(() => {
    const card = pendingCard();
    return card ? { session: createQuestionSession(card), quick: quickAnswersOf(card) !== null } : null;
  });
  const secretWanted = computed(() => (isOarView() ? null : waitingSecret(messages())), {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const secretViews = new Map<string, ViewRef>();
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
    pinned = false;
    settling = false;
    scrollRef?.scrollTo({ y: Math.max(0, lastScroll.y + box.top - TOP_BAR_HEIGHT - 24), animated: true });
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
    composerHeight.set(height);
    if (cardShown() && pinned) easePage(endAt(lastSpacerTop) - before);
  };
  effect(() => {
    const session = question();
    if (session) cardShown.set(session);
  });
  const answerWithDraft = (session: QuestionSession) => {
    if (session.submit(draft())) {
      composer.setText("");
      void draftManager.clear(currentDraftScope());
    }
  };

  const sendDraft = async (mode?: MessageArrival) => {
    const waiting = asked();
    if (waiting && (!waiting.quick || canSend())) {
      answerWithDraft(waiting.session);
      return;
    }
    if (!canSend() || sendingMessage() || keptFromSending()) return;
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
    const body = quote ? `> ${quote.text.replace(/\n/g, "\n> ")}\n\n${words}` : words;
    const defaultArrival: MessageArrival = activeView().kind === "worker" ? "steer" : "interrupt";
    const arrival: MessageArrival | undefined = isRunningNow() ? (mode ?? defaultArrival) : undefined;
    pinned = true;
    held = false;
    if (starting()) animateLayout("dock");
    if (await sendAndEmpty(() => submitMessage(body, arrival, replyState))) quotedSnippet.set(null);
  };

  const overlayOpen = () =>
    Boolean(
      settingsOpen() ||
        searchOpen() ||
        modelPickerOpen() ||
        mediaViewer() ||
        isFindOpen() ||
        onboardingOpen() ||
        helperView() ||
        question() !== null,
    );

  return (
    <View
      testID="conversation-pane"
      focusable
      onKeyDown={(e) => {
        const hasSelection = Boolean(selectionQuote());
        if (e.key === "Escape" && !overlayOpen() && !hasSelection) {
          focusComposer();
          return;
        }
        handleTypeToFocus(e, {
          overlayOpen: overlayOpen(),
          hasTextSelection: hasSelection,
          composerFocused: isComposerFocused(),
          focusComposer,
          appendText: appendToComposer,
        });
      }}
      onFileDragEnter={() => fileDropActive.set(true)}
      onFileDragLeave={() => fileDropActive.set(false)}
      onFileDrop={(e) => {
        fileDropActive.set(false);
        void uploadDroppedUris(e.uris);
      }}
      class={`flex-1 bg-background ${sidebarSlide.arriving() ? "" : "overflow-hidden"}`}
      onLayout={(e) => {
        paneWidth.set(e.bounds.size.width);
        paneHeight.set(e.bounds.size.height);
      }}
    >
      <ConversationTopBar title={headerTitle} taskAccount={taskAccount} onCopyConversation={copyConversation} />

      <TopBarScroll
        testID="conversation-scroll"
        surface="background"
        foot={starting() || helperView() ? undefined : composerHeight()}
        ref={(ref) => {
          scrollRef = ref;
        }}
        onScroll={onTranscriptScroll}
        contentClass={`w-full ${MEASURE.conversation} self-center ${isPhone ? "px-4" : "px-10"} pb-5 gap-7`}
        contentStyle={{ ...follow.style, paddingTop: 24 + findBarRoom() }}
        style={stageMotion.style}
      >
        <If when={connectionState() === "loading" && !bootstrapData()}>
          <LoadingLine testID="connecting" label={t("convPane.connecting")} />
        </If>

        <If when={isOarView()}>
          <If when={oarLoading()}>
            <SkeletonMessages label={t("convPane.loadingOar")} />
          </If>
          <If when={oarError()}>
            <NoticeCard tone="error" title={t("convPane.oarLoadFailed")} detail={oarError() ?? undefined} />
          </If>
          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            class={`gap-4 ${TEXT_SELECTION_CLASS}`}
          >
            <If when={!helperView()}>
              <If when={hasEarlierRecords()}>
                <Button
                  testID="load-earlier-records"
                  disabled={earlierLoading()}
                  onPress={() => {
                    pinned = false;
                    settling = false;
                    void loadEarlierRecords();
                  }}
                  class="self-center rounded-full px-3 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Text class="text-[13px] text-muted-foreground">
                    {earlierLoading() ? traceText().loadingEarlier : traceText().loadEarlier}
                  </Text>
                </Button>
              </If>
              <View class="gap-0">
              <Each of={groupedOar()} key={(item) => item.key}>
                {(item, idx) => {
                  const nextInlineImgs = () => {
                    if (item().kind !== "work") return undefined;
                    const list = groupedOar();
                    const next = list[idx() + 1];
                    if (!next || next.kind !== "assistant") return undefined;
                    const names = new Set<string>();
                    for (const part of readReply(next.text).parts) {
                      if (part.kind === "image") {
                        names.add(imageFileNameOf(part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label).toLowerCase());
                      }
                    }
                    return names.size > 0 ? names : undefined;
                  };
                  const prevTokenUsage = () => {
                    if (item().kind !== "assistant") return undefined;
                    const list = groupedOar();
                    const prev = list[idx() - 1];
                    return prev?.kind === "work" ? prev.tokenUsage : undefined;
                  };
                  const firstUserIdx = () => groupedOar().findIndex((entry) => entry.kind === "user");
                  const isFirstUser = () => item().kind === "user" && idx() === firstUserIdx();
                  const roleOf = (entry: TraceItem | undefined, entryIdx: number) => {
                    if (!entry) return null;
                    if (
                      entry.kind === "user" &&
                      (entry.sender === "coordinator" || (entryIdx === firstUserIdx() && taskOrigin() !== null))
                    ) {
                      return "coordinator";
                    }
                    return entry.kind === "user" ? "user" : entry.kind;
                  };
                  const isCoordinatorMsg = () => roleOf(item(), idx()) === "coordinator";
                  const prevItem = () => groupedOar()[idx() - 1];
                  const nextItem = () => groupedOar()[idx() + 1];
                  const showDivider = () => shouldShowTimeDivider(prevItem()?.at, item().at);
                  const groupedPrev = () =>
                    isGroupedUserPair(
                      prevItem() ? { role: roleOf(prevItem(), idx() - 1)!, at: prevItem()!.at } : null,
                      { role: roleOf(item(), idx())!, at: item().at },
                    );
                  const groupedNext = () =>
                    isGroupedUserPair(
                      { role: roleOf(item(), idx())!, at: item().at },
                      nextItem() ? { role: roleOf(nextItem(), idx() + 1)!, at: nextItem()!.at } : null,
                    );
                  return (
                    <View class={`w-full gap-2 ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"}`}>
                      <If when={showDivider()}>
                        <TimeDivider at={item().at} />
                      </If>
                      <OarRecordRow
                        item={item()}
                        dedupImageNames={nextInlineImgs()}
                        tokenUsage={prevTokenUsage()}
                        groupedPrev={groupedPrev()}
                        groupedNext={groupedNext()}
                        hideFooter={groupedNext()}
                        isCoordinator={isCoordinatorMsg()}
                        coordinatorOrigin={taskOrigin()}
                        isFirstOrigin={isFirstUser() && taskOrigin() !== null}
                      />
                      <TaskFirstRequestMeta
                        show={isFirstUser}
                        branch={checkoutBranch}
                      />
                    </View>
                  );
                }}
              </Each>
              </View>
              <TaskBranchAndPending branch={checkoutBranch} hasUser={() => groupedOar().some((entry) => entry.kind === "user")} pending={unechoedInputs} />
              <QueuedOarInputsList
                items={queuedOarInputs}
                onSendNow={(q) => { const sid = currentTodo()?.oarSessionId; if (sid) void sendQueuedOarInput(sid, q); }}
                onWithdraw={(id) => { const sid = currentTodo()?.oarSessionId; if (sid) void withdrawQueuedOarInput(sid, id); }}
              />
              <OfflineOutboxList items={offlineWorkerMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
              <If when={oarReconnecting()}>
                <TraceReconnecting />
              </If>
              <TaskPages items={artifacts()} replies={taskReplies} />
              <If when={currentTodo()?.app && !helperView()}>
                <TaskAppCards todoIds={[currentTodo()!.id]} />
              </If>
              <View class="w-full gap-1.5">
                <MachineHandoffBanner />
                <TaskLimitNotice todo={currentTodo} state={taskAccount} />
              </View>
            </If>
            <HelperTrace />
          </View>
        </If>

        <TaskBeforeLogSection
          show={() =>
            Boolean(
              activeView().kind === "worker" &&
                currentTodo() &&
                ((!currentTodo()?.oarSessionId && !currentConversationId()) ||
                  (isOarView() &&
                    !helperView() &&
                    !oarLoading() &&
                    !oarError() &&
                    groupedOar().length === 0 &&
                    unechoedInputs().length === 0 &&
                    Boolean(preparingLabel(currentTodo()?.execution?.preparing)))),
            )
          }
          request={taskRequest}
          origin={taskOrigin}
          todo={currentTodo}
        />

        <If when={!isOarView()}>
          <If when={messagesLoading()}>
            <SkeletonMessages label={t("convPane.loadingMessages")} />
          </If>

          <If when={messagesError() && connectionState() !== "error"}>
            <NoticeCard
              tone="error"
              title={t("convPane.messagesLoadFailed")}
              detail={messagesError() ?? undefined}
              action={{ testID: "messages-retry", label: t("convPane.retry"), onPress: () => void loadCurrentMessages() }}
            />
          </If>

          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            selectionMenu={[
              {
                label: t("convPane.quoteFollowup"),
                symbol: "quote.bubble",
                onSelect: () => {
                  const s = selectionQuote();
                  if (s) {
                    selectionQuote.set(null);
                    quotedSnippet.set({ msgId: "menu", text: s.text });
                    focusComposer();
                  }
                },
              },
            ]}
            class={`gap-4 ${TEXT_SELECTION_CLASS}`}
          >
            <Each of={switchMarksAfter(null)} key={(m) => m.id}>
              {(mark) => <ModelSwitchDivider mark={mark()} />}
            </Each>
            <View class="gap-0">
            <Each of={visibleMessages()} key={(m) => m.id}>
              {(msg, idx) => {
                const isUser = () => msg().role === "user";
                const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                const workSteps = () => extractMessageWorkSteps(msg());
                const qBlock = () => {
                  const card = questionCardOf(msg().content);
                  return card && settledCard(card, settledQuestions().get(card.requestId));
                };
                const takeoverCard = () => (isUser() ? null : takeoverCardOf(msg().content, msg().id));
                const offlineNotice = () => extractRunnerOfflineNotice(msg().content);
                const switchedNotice = () => extractAccountSwitchedNotice(msg().content);
                const exhaustedNotice = () => extractQuotaExhaustedNotice(msg().content);
                const isBlocked = (m: typeof msg extends () => infer T ? T : never) =>
                  Boolean(
                    queuedChiefIds().has(m.id) ||
                      extractRunnerOfflineNotice(m.content) ||
                      extractAccountSwitchedNotice(m.content) ||
                      extractQuotaExhaustedNotice(m.content) ||
                      turnFailureOf(m.content),
                  );
                const prevMsg = () => visibleMessages()[idx() - 1];
                const nextMsg = () => visibleMessages()[idx() + 1];
                const hasBeforeDivider = () => {
                  const prev = prevMsg();
                  return Boolean(
                    coordinatorWork().before.has(msg().id) ||
                      startedTasks().before.has(msg().id) ||
                      reportedTasks().standaloneBefore.has(msg().id) ||
                      (prev && switchMarksAfter(prev.id).length > 0),
                  );
                };
                const hasAfterDivider = () => {
                  const next = nextMsg();
                  return Boolean(
                    switchMarksAfter(msg().id).length > 0 ||
                      (next &&
                        (coordinatorWork().before.has(next.id) ||
                          startedTasks().before.has(next.id) ||
                          reportedTasks().standaloneBefore.has(next.id))),
                  );
                };
                const showDivider = () => shouldShowTimeDivider(prevMsg()?.createdAt, msg().createdAt);
                const groupedPrev = () => {
                  const prev = prevMsg();
                  if (!prev) return false;
                  return isGroupedUserPair(
                    { role: prev.role, at: prev.createdAt },
                    { role: msg().role, at: msg().createdAt },
                    {
                      prevBlocked: isBlocked(prev),
                      currBlocked: isBlocked(msg()),
                      hasIntervening: hasBeforeDivider(),
                    },
                  );
                };
                const groupedNext = () => {
                  const next = nextMsg();
                  if (!next) return false;
                  return isGroupedUserPair(
                    { role: msg().role, at: msg().createdAt },
                    { role: next.role, at: next.createdAt },
                    {
                      prevBlocked: isBlocked(msg()),
                      currBlocked: isBlocked(next),
                      hasIntervening: hasAfterDivider(),
                    },
                  );
                };
                return (
                  <View class={`gap-4 ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"}`}>
                    <If when={showDivider()}>
                      <TimeDivider at={msg().createdAt} />
                    </If>
                    <If when={coordinatorWork().before.get(msg().id)}>
                      {(work) => <CoordinatorWork work={work()} />}
                    </If>
                    <If when={startedTasks().before.get(msg().id)}>
                      {(tasks) => <TaskGroup tasks={tasks()} />}
                    </If>
                    <If when={reportedTasks().standaloneBefore.get(msg().id)}>
                      {(reports) => (
                        <View class={startedTasks().before.has(msg().id) ? "pt-4" : ""}>
                          <ReportedTaskGroup reports={reports()} />
                        </View>
                      )}
                    </If>
                    <If when={switchedNotice()}>
                      {(notice) => <AccountSwitchedDivider id={msg().id} notice={notice()} />}
                    </If>
                    <If when={exhaustedNotice()}>
                      {(notice) => <QuotaExhaustedDivider id={msg().id} notice={notice()} />}
                    </If>
                    <If when={!switchedNotice() && !exhaustedNotice()}>
                      <View class={isUser() ? "items-end" : "items-start gap-2"}>
                      <TurnFailureRow
                        message={msg()}
                        latest={visibleMessages().at(-1)?.id === msg().id}
                        onSwapModel={() => modelPickerOpen.set(true)}
                      />
                      <If when={offlineNotice()}>
                        {(notice) => <RunnerOfflineNoticeCard notice={notice()} />}
                      </If>
                      <If when={isUser()}>
                        <UserBubble
                          text={text()}
                          at={msg().createdAt}
                          findKey={msg().id}
                          groupedPrev={groupedPrev()}
                          groupedNext={groupedNext()}
                          hideFooter={groupedNext()}
                          queued={queuedChiefIds().has(msg().id)}
                          queuedId={msg().id}
                          onSendNow={() => void sendQueuedChiefMessage(msg().id)}
                          onWithdraw={() => void withdrawQueuedChiefMessage(msg().id)}
                        />
                      </If>
                      <If when={!isUser() && workSteps().length > 0}>
                        <WorkTraceDisclosure
                          testID="chief-work-group"
                          steps={workSteps()}
                          state={chiefWorkState(msg().id, workSteps())}
                          durationMs={messageDuration(msg().content)}
                        />
                      </If>
                      <If when={qBlock()}>
                        {(card) => (
                          <QuestionInConversation
                            card={card()}
                            session={asked()?.session.card.requestId === card().requestId ? (asked()?.session ?? null) : null}
                            typing={draft().trim().length > 0}
                          />
                        )}
                      </If>
                      <If when={isUser() ? null : secretCardOf(msg().content)}>
                        {(card) => (
                          <SecretCard
                            card={card()}
                            onView={(view) => {
                              if (view) secretViews.set(card().requestId, view);
                              else secretViews.delete(card().requestId);
                              void placeSecret();
                            }}
                          />
                        )}
                      </If>
                      <If when={takeoverCard()}>{(card) => <TakeoverCard card={card()} />}</If>
                      <If when={isUser() ? null : codeCardOf(msg().content)}>{(card) => <CodeCard card={card()} />}</If>
                      <If when={isUser() ? null : projectCreateCardOf(msg().content)}>{(card) => <CreateProjectCard card={card()} />}</If>
                      <If when={!isUser() && !isCardMessage(msg().content) && !takeoverCard() && text().length > 0}>
                        <View
                          class="w-full"
                          onContextMenu={(e) =>
                            openNativeMenu(
                              [
                                {
                                  label: t("convPane.copyFullText"),
                                  symbol: "doc.on.doc",
                                  onSelect: () => {
                                    void Clipboard.writeText(readableReply(text()));
                                  },
                                },
                                {
                                  label: t("convPane.quoteFollowup"),
                                  symbol: "quote.bubble",
                                  onSelect: () => {
                                    quotedSnippet.set({ msgId: msg().id, text: readableReply(text()).slice(0, 200) });
                                    focusComposer();
                                  },
                                },
                              ],
                              e.pagePosition,
                            )
                          }
                        >
                          <AssistantReply
                            text={text()}
                            msgId={msg().id}
                            at={msg().createdAt}
                            leadsOn={leadsOn(msg().id)}
                            awaited={msg().id === awaitedReply()}
                            tokenUsage={msg().tokenUsage ?? undefined}
                            reports={reportedTasks().forReply.get(msg().id)}
                          />
                        </View>
                      </If>
                      </View>
                    </If>
                    <TaskAppCards todoIds={appsAfter()(msg().id)} />
                    <Each of={switchMarksAfter(msg().id)} key={(m) => m.id}>
                      {(mark) => <ModelSwitchDivider mark={mark()} />}
                    </Each>
                  </View>
                );
              }}
            </Each>
            </View>

            <OfflineOutboxList items={offlineConversationMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
            <If when={coordinatorWork().trailing}>{(work) => <CoordinatorWork work={work()} />}</If>
            <If when={startedTasks().trailing.length > 0}>
              <TaskGroup tasks={startedTasks().trailing} />
            </If>
            <HoldingWorkTrace />
            <If when={reportedTasks().trailing.length > 0}>
              <View class={startedTasks().trailing.length > 0 ? "pt-4" : ""}>
                <ReportedTaskGroup reports={reportedTasks().trailing} />
              </View>
            </If>
            <If
              when={
                ((liveActivity() || thinkingAloud()) && coordinatorWork().trailing?.state !== "active") ||
                liveStreamText().length > 0
              }
            >
              <View testID="assistant-streaming" class="w-full gap-1.5">
                <If when={coordinatorWork().trailing?.state !== "active" && !liveStreamText() && (liveActivity() || thinkingAloud())}>
                  <Arriving>
                    <ShimmerText class="text-[14px] text-muted-foreground" style={{ numberOfLines: 2 }}>
                      {liveActivity() || traceText().thinking}
                    </ShimmerText>
                  </Arriving>
                </If>
                <If when={liveStreamText().length > 0}>
                  <LiveReply text={liveStreamText()} onTouch={holdStill} reserveActions />
                </If>
              </View>
            </If>
            <OwnBrowserSetupPanel messages={messages()} onSend={(text) => void submitMessage(text)} />
            <If when={suggestedReplies().length > 0 && !question()}>
              <ReplyChips
                testID="quick-replies"
                itemID="quick-reply"
                label={t("convPane.suggestedReplies")}
                replies={suggestedReplies()}
                disabled={sendingReply() || sendingMessage()}
                keyed={draft().trim().length === 0 && !modelPickerOpen()}
                onPick={(index) => void sendSuggested(index)}
              />
            </If>
          </View>
        </If>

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
            lastSpacerTop = e.bounds.origin.y;
            const inSight = moved !== 0 && Math.abs(moved) < paneHeight() / 2;
            if (pinned && !held && inSight && !composerResized && !widthResized && (answerSettling || isRunningNow())) {
              scrollRef?.scrollToEnd({ animated: false });
              if (liveStreamText().length === 0) easePage(scrolled);
              return;
            }
            if (
              shouldFollowLayout({
                pinned,
                held,
                settling,
                running: isRunningNow(),
                composerResized,
                widthResized,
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
        <If when={isPhone && visibleMessages().length > 0 && !starting()}>
          <Text testID="phone-ai-disclaimer" class="px-4 pb-2 text-center text-[11px] text-muted-foreground/75">
            {t("convPane.aiDisclaimer")}
          </Text>
        </If>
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
            pinned = true;
            held = false;
            scrollRef?.scrollToEnd({ animated: true });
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
          style={{ position: "absolute", bottom: dockLift(), left: 0, right: 0, paddingBottom: dockFoot(), pointerEvents: "box-none" }}
          class={`pt-1.5 gap-2 ${narrow() ? "px-2.5" : "px-4"}`}
        >
          <View
            class={`w-full self-center ${boxWidth()}`}
            onLayout={(e) => composerWidth.set(e.bounds.size.width)}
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
                    <QuestionPanel session={session()} typing={draft().trim().length > 0} live={question() !== null} />
                  </View>
                </Reveal>
              )}
            </If>
            <If
              when={isPhone && voice.active() && !talk.active()}
              else={
            <View
              class="w-full"
              style={isPhone && suggestions.activeKey() === "command" ? { borderRadius: 22, borderCurve: "continuous", borderWidth: 1, borderColor: "rgba(214, 104, 72, 0.5)" } : undefined}
            >
            <SharedComposerShell
              testID="composer-bar"
              inputTestID="composer-input"
              sendTestID="composer-send-btn"
              stopTestID="composer-stop-btn"
              micTestID="composer-mic-btn"
              talkTestID="composer-talk-btn"
              surfaceRef={(r) => {
                composerBarRef = r;
              }}
              session={composer}
              placeholder={composerPlaceholder()}
              onPasteFiles={(paste) => void uploadPastedFiles(paste)}
              voice={voice}
              talk={talk}
              canTalk={canTalk()}
              canSend={canSend()}
              busy={sendingMessage()}
              running={isRunningNow()}
              singleRow={composerSingleRow()}
              hideSend={question() !== null}
              stopLabel={t("convPane.stopRun")}
              onSend={() => void sendDraft()}
              onStop={() => void stopActiveRun()}
              header={
                <>
                  <ComposerQuoteChip />
                  <If when={pendingAttachments().length > 0}>
                    <PendingAttachments files={pendingAttachments()} />
                  </If>
                </>
              }
              leading={
                <ComposerPlusMenu
                  quiet={question() !== null}
                  popupWidth={composerWidth()}
                  composer={() => composerBarRef}
                  leave={leaveVoice()}
                />
              }
              controls={
                <If when={!question()}>
                  <ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(taskAccount()) : null)} />
                  <If when={conversationContext()}>
                    {(context) => <ContextRing context={context()} zoom={appZoom()} />}
                  </If>
                </If>
              }
              trailing={
                <If when={question()}>
                  {(session) => <QuestionActions session={session()} onAnswer={() => answerWithDraft(session())} />}
                </If>
              }
            />
            </View>
              }
            >
              <PhoneVoicePanel voice={voice} onSend={() => voice.finishAndSend(() => void sendDraft())} />
            </If>
          </View>
        </View>
      </If>
      <FileDropOverlay active={fileDropActive()} />
    </View>
  );
}
