import {
  cleanup,
  computed,
  effect,
  keymap,
  linkedSignal,
  type MouseEvent,
  type ScrollRef,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { Button } from "nsh/base";
import { openMacPermissionPane } from "../../api/auth-and-machines";
import { fetchChiefContextBreakdown } from "../../api/cairn-client";
import type { MessageArrival } from "../../api/types";
import { t } from "../../i18n";
import { animateLayout } from "../../lib/animate-layout";
import { hasMarkdownList } from "../../lib/composer-doc";
import { draftScopeForView } from "../../lib/composer-drafts";
import { lastSentConversationText } from "../../lib/composer-recall";
import { extractMessageText, isPureSystemNoise, phaseTone } from "../../lib/format";
import { askAttachmentScope, firstPendingQuestion, quickAnswersOf, sameQuestionCard } from "../../lib/pending-question";
import { isPhone } from "../../lib/phone";
import { SHORTCUTS } from "../../lib/shortcuts";
import {
  bindStagePortalRuntime,
  createInitialStagePortalState,
  decideStageSwipe,
  hasStagePinGuard,
  reduceStagePortal,
  registerStagePortalCommands,
  resolveStageEscapeAction,
  resolveStageSurface,
  resolveStageTarget,
  type StagePinGuards,
  type StagePortalAction,
  type StagePortalState,
  type StageSurface,
  type StageTargetMode,
  subscribeStagePortalEvents,
} from "../../lib/stage-portal";
import {
  submitStagePortalDraft,
  syncViewForStageTail,
  uploadStageDroppedUris,
  uploadStagePastedFiles,
} from "../../lib/stage-portal-actions";
import { readyAttachmentTokensFor } from "../../lib/question-answer-attachments";
import { createVoiceInput } from "../../lib/voice-input";
import {
  createVoiceConversation,
  latestSpokenReplyFromTranscript,
  resolveVoiceHost,
  unspokenMessageKey,
} from "../../lib/voice-conversation";
import { createVoiceSounds } from "../../lib/voice-sounds";
import { markActiveShortcutTarget, registerShortcutTarget } from "../../lib/window-shortcuts";
import { visibleReply } from "../../lib/work-trace";
import {
  activeRightTabObj,
  activeRun,
  allTodos,
  activeView,
  annotating,
  appZoom,
  bootstrapData,
  conversationContext,
  conversationIdForView,
  createProjectOpen,
  hostConfig,
  liveStreamText,
  liveStreamThinking,
  mediaViewer,
  messages,
  modelNeededOpen,
  onboardingOpen,
  outboxForConversation,
  pendingAttachments,
  pendingAttachmentsFor,
  quotedSnippet,
  rightExpanded,
  rightOpen,
  sameView,
  searchOpen,
  selectionQuote,
  sendingMessage,
  settingsOpen,
  settledQuestions,
  shortcutsOpen,
  showToast,
  sidebarLaidWidth,
  stopActiveRun,
  toggleRightExpanded,
} from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { FloatingSurface } from "../../ui/floating-primitives";
import { LoadingLine, ShimmerText } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { rightExpandSlide, rightSlide, sidebarSlide } from "../../ui/panel-slide";
import { ContextRing } from "../../ui/primitives";
import { Reveal } from "../../ui/reveal";
import { FILL, glassOverPage } from "../../ui/surface-tokens";
import { MEASURE } from "../../ui/typography-tokens";
import { renderAnnotateGlassPill } from "../preview/AnnotatedPage";
import { ComposerSuggestionPanel, createComposerSuggestions } from "../conversation/ComposerSuggestions";
import {
  ComposerQuoteChip,
  createManagedComposer,
  isMainComposerSingleRow,
  ModelPickerPopover,
  registerStageComposer,
  toWindowQuestionControls,
} from "../conversation/ConversationComposer";
import { ComposerPlusMenu } from "../conversation/ConversationMenus";
import { AssistantReply, LiveReply } from "../conversation/ConversationMessageParts";
import { PendingAttachments, UserBubble } from "../conversation/MessageAttachments";
import { createQuestionSession, QuestionPanel } from "../conversation/QuestionPanel";
import {
  createQuestionComposerBridge,
  QuestionComposerAttachments,
  QuestionComposerControls,
  QuestionComposerLeading,
} from "../conversation/QuestionComposerBridge";
import { SharedComposerShell } from "../conversation/SharedComposerShell";

const TAIL_MESSAGE_LIMIT = 14;
const WHISPER_PREVIEW_CHARS = 52;
const WARM_PLACEHOLDER_SURFACE: StageSurface = {
  kind: "panel",
  key: "__warm__",
  initialDock: "full",
  expandOnHover: true,
  canScroll: true,
  attachmentId: null,
  todoId: null,
};

function truncatePreview(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= WHISPER_PREVIEW_CHARS) return flat;
  return `${flat.slice(0, WHISPER_PREVIEW_CHARS)}...`;
}

export function StageCoordinatorPortal() {
  const composerWidth = signal(708);
  const dockHeight = signal(68);
  const portalHeight = signal(820);

  let composerBarRef: ViewRef | undefined;
  let tailScrollRef: ScrollRef | undefined;
  let tailPinned = true;
  let prevRunning = false;
  let prevAssistantKey = "";

  const blockingModalOpen = () =>
    Boolean(
      settingsOpen() ||
        searchOpen() ||
        onboardingOpen() ||
        shortcutsOpen() ||
        createProjectOpen() ||
        modelNeededOpen(),
    );

  const surface = computed(() => {
    const viewer = mediaViewer();
    const viewerItem = viewer ? (viewer.items[viewer.index] ?? null) : null;
    const tab = activeRightTabObj();
    return resolveStageSurface({
      isPhone,
      inWorkspace: true,
      blockingModalOpen: blockingModalOpen(),
      mediaViewerAttachmentId: viewerItem?.attachmentId ?? null,
      rightOpen: rightOpen(),
      rightExpanded: rightExpanded(),
      rightLeaving: rightSlide.leaving() || rightExpandSlide.arriving(),
      activeTab: tab
        ? {
            id: tab.id,
            kind: tab.kind,
            title: tab.title,
            todoId: tab.todoId ?? null,
            outputItem: tab.outputItem
              ? { artifact: { attachmentId: tab.outputItem.artifact.attachmentId } }
              : null,
          }
        : null,
    });
  });

  const surfaceKey = computed(() => surface()?.key ?? null);
  const isAppSurface = computed(() => surface()?.kind === "app");
  const targetMode = linkedSignal<StageTargetMode>(() => {
    void isAppSurface();
    return "coordinator";
  });
  const hoveringDock = linkedSignal(() => {
    void surfaceKey();
    return false;
  });
  const plusOpen = linkedSignal(() => {
    void surfaceKey();
    return false;
  });
  const stageModelPickerOpen = linkedSignal(() => {
    void surfaceKey();
    return false;
  });
  const inputFocused = linkedSignal(() => {
    void surfaceKey();
    return false;
  });

  const targetView = computed(() => resolveStageTarget(activeView(), surface(), targetMode()));
  const targetDraftScope = () => draftScopeForView(targetView());
  const targetProjectName = () => {
    const v = targetView();
    if (v.kind !== "project") return null;
    return bootstrapData()?.projects.find((p) => p.id === v.projectId)?.name ?? null;
  };
  const showsTargetMessages = () => sameView(targetView(), activeView());

  const targetMessages = computed(() => {
    if (!showsTargetMessages()) return [];
    return messages().filter((m) => {
      if (isPureSystemNoise(m)) return false;
      if (m.role === "user") return true;
      return extractMessageText(visibleReply(m.content)).trim().length > 0;
    });
  });
  const recentTailMessages = computed(() => targetMessages().slice(-TAIL_MESSAGE_LIMIT));

  const targetRunning = () => {
    const v = targetView();
    if (v.kind === "worker") {
      const todo = allTodos().find((item) => item.id === v.todoId);
      return Boolean(todo && phaseTone(todo.phase) === "running");
    }
    if (!showsTargetMessages()) return false;
    return (
      Boolean(activeRun() && (activeRun() as { phase?: string }).phase !== "holding_updates") ||
      liveStreamText().length > 0 ||
      liveStreamThinking()
    );
  };

  const pendingCard = computed(
    () => {
      if (!showsTargetMessages() || targetView().kind === "worker" || surface()?.kind === "media") return null;
      return firstPendingQuestion(messages(), settledQuestions());
    },
    { equals: (a, b) => a?.requestId === b?.requestId },
  );
  const livePendingCard = computed(
    () => {
      if (!showsTargetMessages() || targetView().kind === "worker" || surface()?.kind === "media") return null;
      return firstPendingQuestion(messages(), settledQuestions());
    },
    { equals: sameQuestionCard },
  );
  const asked = computed(() => {
    const card = pendingCard();
    if (!card) return null;
    const readCard = () => {
      const current = livePendingCard();
      return current && current.requestId === card.requestId ? current : card;
    };
    return {
      session: createQuestionSession(readCard),
      quick: quickAnswersOf(card) !== null,
    };
  });
  const question = () => (asked()?.quick ? null : (asked()?.session ?? null));
  const activeQuestion = () => {
    const session = question();
    return session && !session.collapsed() ? session : null;
  };
  const pendingNotesCount = () => pendingAttachments().filter((a) => Boolean(a.note)).length;

  const isAnnotatingCurrent = () => {
    const s = surface();
    return Boolean(s?.attachmentId && annotating() === s.attachmentId);
  };

  const { composer, currentDraftScope, sendAndEmpty, clearCurrentDraft } = createManagedComposer(
    () => {
      if (untracked(voice.active)) voice.finish();
      else submitDraft();
    },
    () => {
      if (!untracked(voice.active)) submitDraft("queue");
    },
    () => {
      if (!showsTargetMessages() || targetView().kind === "worker") return null;
      const v = targetView();
      const teamId = bootstrapData()?.teamId ?? null;
      const projectId = v.kind === "project" ? v.projectId : null;
      const convId = conversationIdForView(v);
      return lastSentConversationText(messages(), outboxForConversation(hostConfig(), convId, projectId, teamId));
    },
    { scope: targetDraftScope, registerMain: false, isActive: () => Boolean(surface()) },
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
              testID: "stage-voice-open-settings",
              onPress: () => openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);
  const talk = createVoiceConversation({
    voice,
    words: composer.text,
    send: () => submitDraft("interrupt"),
    stop: () => stopActiveRun(),
    sending: sendingMessage,
    running: () => targetRunning(),
    reply: () =>
      latestSpokenReplyFromTranscript({
        isOar: false,
        oarItems: [],
        messages: messages(),
        extractText: (raw) => extractMessageText(visibleReply(raw)),
      }),
    writing: liveStreamText,
    host: () => resolveVoiceHost(hostConfig, () => bootstrapData()?.teamId),
    onUnspoken: (why) => showToast(t(unspokenMessageKey(why)), { tone: "warn" }),
  });
  createVoiceSounds({ talking: talk.active, hearing: voice.active });
  cleanup(talk.end);

  const draft = composer.text;
  const canSend = () =>
    draft().trim().length > 0 ||
    pendingAttachments().some((a) => !a.uploading && !a.error && Boolean(a.token));

  const suggestions = createComposerSuggestions(composer.editor, {
    running: () => targetRunning(),
    quiet: () => activeQuestion() !== null,
    pickModel: () => stageModelPickerOpen.set(true),
  });
  const questionBridge = createQuestionComposerBridge({
    question: () => (surface() && portalState().dock === "full" ? question() : null),
    chatEditor: () => composer,
    chatHasDraft: () =>
      draft().trim().length > 0 || pendingAttachments().length > 0 || Boolean(quotedSnippet()),
    canBindTab: () => Boolean(surface()) && !blockingModalOpen() && suggestions.activeKey() === null,
    shortcutTargetKind: "conversation",
  });

  const popoverOpen = () =>
    plusOpen() || stageModelPickerOpen() || suggestions.activeKey() !== null;

  const isEditorFocusedInFullDock = () =>
    inputFocused() ||
    (untracked(portalState).dock === "full" && Boolean(composer.editor.isFocused));

  const pinGuards = (): StagePinGuards => ({
    inputFocused: isEditorFocusedInFullDock(),
    hasDraft: draft().trim().length > 0,
    hasAttachments: pendingAttachments().length > 0,
    hasQuote: Boolean(quotedSnippet()),
    popoverOpen: popoverOpen(),
    hoveringDock: hoveringDock(),
    tailOpen: portalState().tailOpen,
    annotating: isAnnotatingCurrent(),
    running: targetRunning(),
    needsYou: Boolean(activeQuestion()),
  });

  const tailMounted = signal(false);
  const dispatch = (action: StagePortalAction, guardsOverride?: StagePinGuards) => {
    const prev = untracked(portalState);
    const next = reduceStagePortal(prev, action, guardsOverride ?? untracked(pinGuards));
    if (
      next.dock === prev.dock &&
      next.tailOpen === prev.tailOpen &&
      next.upAccum === prev.upAccum &&
      next.unreadReply === prev.unreadReply
    ) {
      return;
    }
    if (next.tailOpen) tailMounted.set(true);
    if (next.dock !== prev.dock || next.tailOpen !== prev.tailOpen) {
      animateLayout("dock");
    }
    portalState.set(next);
  };

  const blurAndRetractIfClickOnly = () => {
    inputFocused.set(false);
    hoveringDock.set(false);
    if (composer.editor.isFocused) composer.editor.blur();
    const s = untracked(surface);
    if (s && s.initialDock === "compact") {
      dispatch(
        { type: "retract-to-default", defaultDock: s.initialDock },
        { ...untracked(pinGuards), inputFocused: false, hoveringDock: false },
      );
    }
  };

  let hoverLeaveTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(hoverLeaveTimer));

  const expandAndFocus = () => {
    clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = undefined;
    dispatch({ type: "expand-and-focus" });
    inputFocused.set(true);
    markActiveShortcutTarget("stage-portal");
    queueMicrotask(() => composer.editor.focus());
  };

  const openTail = () => {
    syncViewForStageTail(untracked(targetView));
    dispatch({ type: "open-tail" });
  };

  const handleDockEnter = () => {
    clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = undefined;
    if (!untracked(surface) || untracked(isAnnotatingCurrent)) return;
    hoveringDock.set(true);
    if (untracked(portalState).dock === "compact" && activeOrWarmSurface().expandOnHover) {
      dispatch({ type: "hover-enter" });
    }
  };

  const handleDockLeave = () => {
    if (!untracked(surface)) return;
    clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = undefined;
      if (!untracked(surface)) return;
      hoveringDock.set(false);
      if (activeOrWarmSurface().expandOnHover) {
        dispatch(
          { type: "hover-leave" },
          { ...untracked(pinGuards), hoveringDock: false },
        );
      }
    }, 180);
  };

  const toggleTail = () => {
    if (!untracked(portalState).tailOpen) {
      syncViewForStageTail(untracked(targetView));
    }
    dispatch({ type: "toggle-tail" });
  };

  const restoreSplit = () => {
    const s = untracked(surface);
    dispatch({ type: "close-tail" });
    if (s?.kind === "media") mediaViewer.set(null);
    else toggleRightExpanded();
  };

  let swipeStart: { x: number; y: number } | null = null;
  const handleDockSwipeMove = (e: MouseEvent) => {
    if (!e.pressedButton) {
      swipeStart = null;
      return;
    }
    if (!swipeStart) {
      swipeStart = { x: e.position.x, y: e.position.y };
      return;
    }
    const decision = decideStageSwipe(
      e.position.y - swipeStart.y,
      e.position.x - swipeStart.x,
      untracked(portalState).dock,
    );
    if (decision === "collapse") {
      swipeStart = null;
      composer.editor.blur();
      inputFocused.set(false);
      hoveringDock.set(false);
      dispatch({ type: "swipe-collapse" });
    } else if (decision === "expand") {
      swipeStart = null;
      dispatch({ type: "swipe-expand" });
    }
  };
  const resetSwipe = () => {
    swipeStart = null;
  };

  const submitDraft = (mode?: MessageArrival): Promise<boolean> => {
    const s = untracked(surface);
    if (!s) return Promise.resolve(false);
    return submitStagePortalDraft({
      targetView: untracked(targetView),
      draftScope: untracked(currentDraftScope),
      words: untracked(draft),
      canSend: untracked(canSend),
      running: untracked(targetRunning),
      sending: untracked(sendingMessage),
      question: Boolean(untracked(asked)?.quick) ? (untracked(asked)?.session ?? null) : null,
      quickQuestion: Boolean(untracked(asked)?.quick),
      quote: untracked(quotedSnippet),
      voice,
      mode,
      clearDraft: clearCurrentDraft,
      sendAndEmpty,
      onBeforeSend: () => dispatch({ type: "expand-and-focus" }),
    });
  };

  const canTalk = () => !targetRunning() && !canSend() && voice.available();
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
    const v = targetView();
    if (v.kind === "worker") return t("stagePortal.placeholderWorker");
    const name = targetProjectName();
    return name ? t("stagePortal.placeholderProject", { name }) : t("stagePortal.placeholderDefault");
  };

  const compactLabel = () => {
    if (question()) return t("stagePortal.compactNeedsYou");
    if (targetRunning()) return t("stagePortal.compactRunning");
    const v = targetView();
    if (v.kind === "worker") return t("stagePortal.compactPlaceholderWorker");
    const name = targetProjectName();
    return name ? t("stagePortal.compactPlaceholderProject", { name }) : t("stagePortal.compactPlaceholder");
  };

  const tailHeaderTitle = () => {
    const v = targetView();
    if (v.kind === "worker") return t("stagePortal.tailTitleWorker");
    return targetProjectName() ?? t("stagePortal.tailTitle");
  };

  const lastAssistantText = computed(() => {
    const last = targetMessages().findLast(
      (m) => m.role === "assistant" && extractMessageText(visibleReply(m.content)).trim().length > 0,
    );
    return last ? { id: last.id, text: extractMessageText(visibleReply(last.content)) } : null;
  });

  const whisperInfo = () => {
    if (portalState().tailOpen || isAnnotatingCurrent()) return null;
    if (question()) {
      return portalState().dock === "compact"
        ? { tone: "waiting" as const, text: t("stagePortal.whisperNeedsYou") }
        : null;
    }
    if (targetRunning()) return { tone: "running" as const, text: t("stagePortal.whisperWorking") };
    if (portalState().unreadReply) {
      const preview = truncatePreview(lastAssistantText()?.text ?? "");
      if (preview) return { tone: "reply" as const, text: t("stagePortal.whisperReply", { preview }) };
    }
    return null;
  };

  const initialSurfaceGuards = (): StagePinGuards => ({
    inputFocused: false,
    hasDraft: untracked(draft).trim().length > 0,
    hasAttachments: untracked(pendingAttachments).length > 0,
    hasQuote: Boolean(untracked(quotedSnippet)),
    popoverOpen: false,
    hoveringDock: false,
    tailOpen: false,
    annotating: untracked(isAnnotatingCurrent),
    running: untracked(targetRunning),
    needsYou: Boolean(untracked(activeQuestion)),
  });

  const portalState = linkedSignal<StagePortalState>(() => {
    void surfaceKey();
    const s = untracked(surface);
    prevRunning = untracked(targetRunning);
    prevAssistantKey = untracked(lastAssistantText)?.id ?? "";
    if (!s) return createInitialStagePortalState("full");
    return reduceStagePortal(
      createInitialStagePortalState(s.initialDock),
      { type: "reset", initialDock: s.initialDock },
      initialSurfaceGuards(),
    );
  });

  const composerSingleRow = () =>
    isMainComposerSingleRow({
      draft: draft(),
      placeholder: composerPlaceholder(),
      composerWidth: composerWidth(),
      voiceAvailable: voice.available(),
      voiceActive: voice.active(),
      question: null,
    });

  cleanup(
    bindStagePortalRuntime({
      active: () => Boolean(surface()),
      tailOpen: () => Boolean(surface()) && portalState().tailOpen,
      capturingKeys: () =>
        Boolean(surface()) &&
        (inputFocused() ||
          (portalState().dock === "full" && Boolean(composer.editor.isFocused)) ||
          popoverOpen() ||
          portalState().tailOpen),
    }),
  );

  effect(() => {
    if (!surface()) return;
    if (hasStagePinGuard(pinGuards()) && untracked(portalState).dock !== "full") {
      queueMicrotask(() => {
        if (!untracked(surface)) return;
        if (hasStagePinGuard(untracked(pinGuards)) && untracked(portalState).dock !== "full") {
          dispatch({ type: "guard-activated" });
        }
      });
    }
  });

  effect(() => {
    if (!surface()) return;
    const running = targetRunning();
    const latestId = lastAssistantText()?.id ?? "";
    if ((prevRunning && !running) || (latestId && latestId !== prevAssistantKey && prevAssistantKey !== "")) {
      queueMicrotask(() => {
        if (untracked(surface)) dispatch({ type: "incoming-reply" });
      });
    }
    prevRunning = running;
    prevAssistantKey = latestId;
  });

  effect(() => {
    if (!surface()) return;
    cleanup(
      subscribeStagePortalEvents({
        onScroll: (event) => dispatch({ type: "scroll", ...event }),
        onCanvasPress: () => {
          const hadPopover = untracked(popoverOpen);
          dispatch({ type: "canvas-press" });
          if (!hadPopover) blurAndRetractIfClickOnly();
        },
      }),
    );
  });

  const appendStageText = (text: string) => {
    expandAndFocus();
    const existing = untracked(composer.text);
    const sep = existing.length > 0 && !existing.endsWith("\n") && hasMarkdownList(text) ? "\n" : "";
    composer.setText(`${existing}${sep}${text}`);
  };

  effect(() => {
    if (!surface()) return;
    cleanup(
      registerStageComposer({
        focus: expandAndFocus,
        isFocused: isEditorFocusedInFullDock,
        appendText: appendStageText,
        setText: (text) => {
          expandAndFocus();
          composer.setText(text);
        },
        toggleModelPicker: () => {
          dispatch({ type: "expand-and-focus" });
          stageModelPickerOpen.update((v) => !v);
        },
      }),
    );
    cleanup(
      registerStagePortalCommands({
        toggleTail,
        tuckTail: () => dispatch({ type: "close-tail" }),
      }),
    );
    cleanup(
      registerShortcutTarget({
        id: "stage-portal",
        kind: "conversation",
        isOverlayOpen: blockingModalOpen,
        hasTextSelection: () => Boolean(selectionQuote()),
        clearTextSelection: () => selectionQuote.set(null),
        isComposerFocused: () =>
          questionBridge.editingQuestion()
            ? Boolean(questionBridge.editor.editor.isFocused)
            : isEditorFocusedInFullDock(),
        focusComposer: () => {
          if (questionBridge.editingQuestion()) {
            dispatch({ type: "expand-and-focus" });
            inputFocused.set(true);
            markActiveShortcutTarget("stage-portal");
            queueMicrotask(() => questionBridge.editor.editor.focus());
          } else {
            expandAndFocus();
          }
        },
        appendText: (text) => {
          if (questionBridge.editingQuestion()) {
            const existing = questionBridge.editor.text();
            questionBridge.editor.setText(`${existing}${text}`);
            questionBridge.editor.editor.focus();
          } else {
            appendStageText(text);
          }
        },
        pasteFiles: (paste) =>
          questionBridge.editingQuestion() ? questionBridge.onPasteFiles(paste) : uploadStagePastedFiles(paste),
        activeQuestion: () => {
          const session = questionBridge.editingQuestion() ? question() : null;
          const atts = session
            ? readyAttachmentTokensFor(pendingAttachmentsFor(askAttachmentScope(session.card.requestId, session.step())))
            : [];
          return toWindowQuestionControls(session, session?.draft() ?? "", () => composer.editor.blur(), (s) => {
            s.submit();
          }, atts);
        },
      }),
    );
  });

  const stageEscapeAction = () =>
    resolveStageEscapeAction({
      popoverOpen: plusOpen() || stageModelPickerOpen(),
      hasQuestion: Boolean(activeQuestion()?.canDismiss()),
      tailOpen: portalState().tailOpen,
      inputFocused: isEditorFocusedInFullDock(),
      annotating: isAnnotatingCurrent(),
    });

  effect(() => {
    if (!surface()) return;
    cleanup(
      keymap.bind(
        {
          "/": () => {
            expandAndFocus();
            const current = untracked(composer.text);
            if (!current.startsWith("/")) composer.setText(`/${current}`);
          },
        },
        { when: "notEditing" },
      ),
    );
  });

  effect(() => {
    if (!surface() || suggestions.activeKey() !== null || stageEscapeAction() === "passthrough") return;
    cleanup(
      keymap.bind(
        {
          escape: () => {
            const action = untracked(stageEscapeAction);
            if (action === "close-popover") {
              plusOpen.set(false);
              stageModelPickerOpen.set(false);
            } else if (action === "dismiss-question") {
              untracked(question)?.dismiss();
            } else if (action === "close-tail") {
              dispatch({ type: "close-tail" });
            } else if (action === "blur-input") {
              blurAndRetractIfClickOnly();
            } else if (action === "exit-annotate") {
              annotating.set(null);
            }
          },
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  effect(() => {
    if (!portalState().tailOpen) return;
    void recentTailMessages().length;
    void liveStreamText().length;
    tailPinned = true;
    queueMicrotask(() => tailScrollRef?.scrollToEnd({ animated: false }));
    const timer = setTimeout(() => {
      if (tailPinned && untracked(portalState).tailOpen) {
        tailScrollRef?.scrollToEnd({ animated: false });
      }
    }, 80);
    cleanup(() => clearTimeout(timer));
  });

  const stageLeftOffset = () => (!mediaViewer() && sidebarSlide.mounted() ? sidebarLaidWidth() : 0);
  const warmed = signal(false);
  const portalVisible = () => Boolean(surface());
  const portalMounted = () => portalVisible() || warmed();
  const activeOrWarmSurface = () => surface() ?? WARM_PLACEHOLDER_SURFACE;

  effect(() => {
    if (untracked(warmed)) return;
    if (surface()) {
      queueMicrotask(() => warmed.set(true));
      return;
    }
    if (!isPhone && rightOpen() && !rightSlide.moving()) {
      const timer = setTimeout(() => {
        if (untracked(rightOpen) && !untracked(rightSlide.moving)) {
          warmed.set(true);
        }
      }, 150);
      cleanup(() => clearTimeout(timer));
    }
  });

  effect(() => {
    if (!surface()) {
      queueMicrotask(() => {
        if (!untracked(surface) && composer.editor.isFocused) {
          composer.editor.blur();
        }
      });
    }
  });

  return (
    <If when={portalMounted()}>
      <View
        testID="stage-portal-root"
        onTouchStartCapture={() => {
          if (untracked(surface)) markActiveShortcutTarget("stage-portal");
        }}
        onLayout={(e) => {
          const h = e.bounds.size.height;
          if (h > 0 && untracked(portalHeight) !== h) portalHeight.set(h);
        }}
        onFileDrop={(e) => {
          if (untracked(surface)) uploadStageDroppedUris(e.uris);
        }}
        style={{
          position: "absolute",
          left: stageLeftOffset(),
          right: 0,
          bottom: 0,
          paddingBottom: 14,
          zIndex: 30,
          visibility: portalVisible() ? "visible" : "hidden",
          pointerEvents: portalVisible() ? "box-none" : "none",
        }}
        class="px-4"
      >
        <View
          class={`w-full self-center ${MEASURE.composer}`}
          style={{ pointerEvents: portalVisible() ? "box-none" : "none" }}
          onLayout={(e) => {
            const w = e.bounds.size.width;
            if (w > 0 && untracked(composerWidth) !== w) composerWidth.set(w);
          }}
        >
          <If when={tailMounted() || (portalVisible() && portalState().tailOpen)}>
            <Reveal
              open={portalVisible() && portalState().tailOpen}
              onClosed={() => {
                if (!untracked(portalState).tailOpen || !untracked(portalVisible)) {
                  tailMounted.set(false);
                }
              }}
            >
              <View class="pb-2">
              <FloatingSurface preset="popover" testID="stage-portal-tail-popover" style={glassOverPage()} class="w-full">
              <View
                onMouseMove={handleDockSwipeMove}
                onMouseUp={resetSwipe}
                class="h-10 flex-row items-center justify-between border-b-[0.5px] border-foreground/[0.08] px-3.5"
              >
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <If when={targetRunning()} else={<Text class="shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>{tailHeaderTitle()}</Text>}>
                    <ShimmerText class="text-[13px] font-medium">{tailHeaderTitle()}</ShimmerText>
                  </If>
                  <If when={activeOrWarmSurface().kind === "app" && activeOrWarmSurface().todoId}>
                    <View class="flex-row items-center rounded-full bg-foreground/[0.06] p-0.5">
                      <Button
                        testID="stage-portal-target-coordinator"
                        onPress={() => targetMode.set("coordinator")}
                        class={`h-6 items-center justify-center rounded-full px-2.5 ${targetMode() === "coordinator" ? FILL.selected : "hover:bg-foreground/[0.055]"}`}
                      >
                        <Text class="text-[12px] font-medium text-foreground">{t("stagePortal.targetCoordinator")}</Text>
                      </Button>
                      <Button
                        testID="stage-portal-target-worker"
                        onPress={() => targetMode.set("worker")}
                        class={`h-6 items-center justify-center rounded-full px-2.5 ${targetMode() === "worker" ? FILL.selected : "hover:bg-foreground/[0.055]"}`}
                      >
                        <Text class="text-[12px] font-medium text-foreground">{t("stagePortal.targetWorker")}</Text>
                      </Button>
                    </View>
                  </If>
                </View>
                <NativeTooltip
                  text={t("stagePortal.restoreSplit")}
                  keys={activeOrWarmSurface().kind !== "media" ? SHORTCUTS.toggleRightExpand.keys : undefined}
                  disabled={activeOrWarmSurface().kind === "media"}
                  placement="top"
                  testID="tooltip-stage-restore-split"
                >
                  <Button
                    testID="stage-portal-restore-split"
                    onPress={restoreSplit}
                    class="h-7 shrink-0 flex-row items-center rounded-full px-2.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                  >
                    <Text class="text-[12px] font-medium text-muted-foreground">{t("stagePortal.restoreSplit")}</Text>
                  </Button>
                </NativeTooltip>
              </View>
              <AppScroll
                fadeEdges
                ref={(ref) => {
                  tailScrollRef = ref;
                }}
                style={{ maxHeight: 320 }}
                contentClass="px-3.5 py-3"
                onScroll={(e) => {
                  tailPinned = e.contentSize.height - e.size.height - e.offset.y <= 28;
                }}
              >
                <View
                  class="gap-4"
                  onLayout={() => {
                    if (tailPinned) tailScrollRef?.scrollToEnd({ animated: false });
                  }}
                >
                  <If
                    when={recentTailMessages().length > 0 || liveStreamText().length > 0 || targetRunning()}
                    else={<Text class="py-6 text-center text-[13px] text-muted-foreground">{t("stagePortal.emptyTail")}</Text>}
                  >
                    <Each of={recentTailMessages()} key={(m) => m.id}>
                      {(msg) => (
                        <View class={msg().role === "user" ? "items-end" : "items-start w-full"}>
                          <If
                            when={msg().role === "user"}
                            else={
                              <AssistantReply
                                text={extractMessageText(visibleReply(msg().content))}
                                msgId={msg().id}
                                at={msg().createdAt}
                              />
                            }
                          >
                            <UserBubble text={extractMessageText(msg().content)} at={msg().createdAt} findKey={msg().id} />
                          </If>
                        </View>
                      )}
                    </Each>
                    <If when={liveStreamText().length > 0}>
                      <LiveReply text={liveStreamText()} />
                    </If>
                    <If when={targetRunning() && liveStreamText().length === 0}>
                      <LoadingLine label={t("stagePortal.compactRunning")} />
                    </If>
                  </If>
                </View>
              </AppScroll>
            </FloatingSurface>
            </View>
            </Reveal>
          </If>

          <If when={portalVisible() && !portalState().tailOpen && isAnnotatingCurrent()}>
            <View style={{ pointerEvents: "box-none" }} class="items-center">
              {renderAnnotateGlassPill({
                testID: "stage-portal-annotate-bar",
                doneTestID: "stage-portal-annotate-done",
                countTestID: "stage-portal-annotate-count",
                picture: activeOrWarmSurface().kind === "media",
                draftCount: pendingNotesCount(),
                dark: activeOrWarmSurface().kind === "media",
                onDone: () => annotating.set(null),
              })}
            </View>
          </If>

          <If when={portalVisible() && portalState().dock === "full" ? question() : null}>
            {(session) => (
              <View class="pb-1.5">
                <QuestionPanel
                  session={session()}
                  live={questionBridge.editingQuestion()}
                  composerFocused={questionBridge.editorFocused()}
                  overPage={activeOrWarmSurface().kind !== "media"}
                  chatHasDraft={questionBridge.chatHasDraft()}
                  hasQuestionDraft={questionBridge.hasQuestionDraft()}
                  onReturnToOptions={questionBridge.blurEditor}
                  onActivateQuestionMode={questionBridge.activateQuestionMode}
                  onToggleCollapse={questionBridge.toggleMode}
                />
              </View>
            )}
          </If>

          <If when={portalVisible()}>
            <ComposerSuggestionPanel
              suggestions={suggestions}
              width={MEASURE.composer}
              bottom={dockHeight() + 18}
              room={portalHeight()}
            />
          </If>

          <View
            class="min-h-11 justify-end"
            style={{ pointerEvents: "box-none" }}
            onMouseEnter={handleDockEnter}
            onMouseLeave={handleDockLeave}
          >
          <If
            when={portalState().dock === "full" && !isAnnotatingCurrent()}
            else={
              <If when={!isAnnotatingCurrent()}>
                <View
                  style={{ pointerEvents: "box-none" }}
                  class="items-center justify-end"
                >
                  {(() => {
                    const isDark = () => activeOrWarmSurface().kind === "media";
                    const whisper = () => whisperInfo();
                    const primaryTone = () => {
                      if (question() || whisper()?.tone === "waiting") return "text-status-waiting";
                      return isDark() ? "text-white" : "text-foreground";
                    };
                    const mutedTone = () => (isDark() ? "text-white/75" : "text-muted-foreground");
                    const primaryText = () => whisper()?.text ?? compactLabel();
                    const isShimmer = () => (targetRunning() && !question()) || whisper()?.tone === "running";
                    const showHistory = () => !portalState().tailOpen && targetMessages().length > 0;
                    return (
                      <NativeTooltip
                        text={t("stagePortal.expandDockLabel")}
                        keys={SHORTCUTS.focusComposer.keys}
                        disabled={activeOrWarmSurface().expandOnHover}
                        placement="top"
                        testID="tooltip-stage-compact"
                      >
                        <FloatingSurface
                          preset="pill"
                          testID="stage-portal-compact-pill"
                          style={glassOverPage()}
                          class={`h-8 flex-row items-center ${
                            question() || whisper()?.tone === "waiting" ? "border-[0.5px] border-status-waiting/35" : ""
                          }`}
                        >
                          <Button
                            testID="stage-portal-compact-btn"
                            accessibilityLabel={t("stagePortal.expandDockLabel")}
                            onMouseEnter={handleDockEnter}
                            onMouseMove={handleDockSwipeMove}
                            onMouseUp={resetSwipe}
                            onPress={() => {
                              if (whisper()) openTail();
                              else expandAndFocus();
                            }}
                            class={`h-8 flex-row items-center gap-2 rounded-full pl-3.5 ${
                              showHistory() ? "pr-2.5" : "pr-3.5"
                            } ${isDark() ? "hover:bg-white/[0.2]" : "hover:bg-foreground/[0.055]"} active:bg-foreground/[0.14]`}
                          >
                            <If
                              when={isShimmer()}
                              else={
                                <Text
                                  class={`shrink text-[12px] font-medium ${primaryTone()}`}
                                  style={{ numberOfLines: 1, maxWidth: 320, userSelect: "none" }}
                                >
                                  {primaryText()}
                                </Text>
                              }
                            >
                              <ShimmerText class={`text-[12px] font-medium ${isDark() ? "text-white" : ""}`}>
                                {primaryText()}
                              </ShimmerText>
                            </If>
                            <If when={pendingNotesCount() > 0}>
                              <Text
                                class={`rounded-full px-1.5 text-[11px] font-medium ${
                                  isDark() ? "bg-white/[0.18] text-white/90" : "bg-foreground/[0.08] text-muted-foreground"
                                }`}
                                style={{ fontVariant: ["tabular-nums"], userSelect: "none" }}
                              >
                                {t("stagePortal.notesBadge", { count: pendingNotesCount() })}
                              </Text>
                            </If>
                          </Button>
                          <If when={showHistory()}>
                            <View class={`h-3.5 w-[0.5px] ${isDark() ? "bg-white/25" : "bg-foreground/[0.14]"}`} />
                            <NativeTooltip
                              text={t("stagePortal.openTailLabel")}
                              keys={SHORTCUTS.toggleStageTail.keys}
                              placement="top"
                              testID="tooltip-stage-history"
                            >
                              <Button
                                testID="stage-portal-history-btn"
                                accessibilityLabel={t("stagePortal.openTailLabel")}
                                onPress={toggleTail}
                                class={`h-8 flex-row items-center rounded-full pl-2.5 pr-3 ${
                                  isDark() ? "hover:bg-white/[0.2]" : "hover:bg-foreground/[0.055]"
                                } active:bg-foreground/[0.14]`}
                              >
                                <Text
                                  class={`text-[12px] font-medium ${mutedTone()}`}
                                  style={{ fontVariant: ["tabular-nums"], userSelect: "none" }}
                                >
                                  {t("stagePortal.historyPill", { count: targetMessages().length })}
                                </Text>
                              </Button>
                            </NativeTooltip>
                          </If>
                        </FloatingSurface>
                      </NativeTooltip>
                    );
                  })()}
                </View>
              </If>
            }
          >
            <View
              onFocus={() => {
                if (untracked(surface)) inputFocused.set(true);
              }}
              onBlur={() => inputFocused.set(false)}
              onLayout={(e) => {
                const h = e.bounds.size.height;
                if (h > 0 && untracked(dockHeight) !== h) dockHeight.set(h);
              }}
              class="gap-0"
            >
              <Each of={[questionBridge.editingQuestion() ? "question" : "chat"]} key={(slot) => slot}>
                {(slot) =>
                  slot() === "question" && activeQuestion() ? (
                    <SharedComposerShell
                      testID="stage-portal-composer"
                      inputTestID="question-input"
                      sendTestID="stage-portal-send-btn"
                      surfaceRef={(r) => {
                        composerBarRef = r;
                      }}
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
                      overPage={activeOrWarmSurface().kind !== "media"}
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
                      testID="stage-portal-composer"
                      inputTestID="stage-portal-input"
                      sendTestID="stage-portal-send-btn"
                      stopTestID="stage-portal-stop-btn"
                      micTestID="stage-portal-mic-btn"
                      talkTestID="stage-portal-talk-btn"
                      surfaceRef={(r) => {
                        composerBarRef = r;
                      }}
                      session={composer}
                      placeholder={composerPlaceholder()}
                      onPasteFiles={(paste) => uploadStagePastedFiles(paste)}
                      voice={voice}
                      talk={talk}
                      canTalk={canTalk()}
                      canSend={canSend()}
                      busy={sendingMessage()}
                      running={targetRunning()}
                      singleRow={composerSingleRow()}
                      hideSend={false}
                      overPage={activeOrWarmSurface().kind !== "media"}
                      stopLabel={t("convPane.stopRun")}
                      onSend={() => submitDraft()}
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
                          quiet={false}
                          popupWidth={composerWidth()}
                          composer={() => composerBarRef}
                          open={plusOpen}
                          onOpenChange={(next) => plusOpen.set(next)}
                          popoverTestID="stage-plus-popover"
                          triggerTestID="stage-plus-btn"
                        />
                      }
                      controls={
                        <>
                          <If when={!portalState().tailOpen && !isAnnotatingCurrent() && !question() && !popoverOpen() && targetMessages().length > 0}>
                            <NativeTooltip
                              text={t("stagePortal.openTailLabel")}
                              keys={SHORTCUTS.toggleStageTail.keys}
                              placement="top"
                              testID="tooltip-stage-history"
                            >
                              <Button
                                testID="stage-portal-history-btn"
                                accessibilityLabel={t("stagePortal.openTailLabel")}
                                onPress={toggleTail}
                                class="h-7 shrink-0 flex-row items-center rounded-full px-2.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                              >
                                <Text
                                  class="text-[12px] font-medium text-muted-foreground"
                                  style={{ fontVariant: ["tabular-nums"], userSelect: "none" }}
                                >
                                  {t("stagePortal.historyPill", { count: targetMessages().length })}
                                </Text>
                              </Button>
                            </NativeTooltip>
                          </If>
                          <ModelPickerPopover
                            open={stageModelPickerOpen}
                            onOpenChange={(next) => stageModelPickerOpen.set(next)}
                            popoverTestID="stage-model-picker-browser"
                            triggerTestID="stage-model-picker-trigger"
                          />
                          <If when={conversationContext()}>
                            {(context) => (
                              <ContextRing
                                context={context()}
                                zoom={appZoom()}
                                cacheKey={bootstrapData()?.coordinatorChief?.threadId ?? ""}
                                loadBreakdown={() => {
                                  const host = hostConfig();
                                  const boot = bootstrapData();
                                  const tid = boot?.coordinatorChief?.threadId;
                                  if (!host || !boot || !tid) return Promise.resolve(null);
                                  return fetchChiefContextBreakdown(host, boot.teamId, tid);
                                }}
                              />
                            )}
                          </If>
                        </>
                      }
                    />
                  )
                }
              </Each>
            </View>
          </If>
          </View>
        </View>
      </View>
    </If>
  );
}
