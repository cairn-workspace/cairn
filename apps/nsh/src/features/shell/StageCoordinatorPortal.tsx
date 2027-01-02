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
} from "nsh";
import { Button } from "nsh/base";
import { fetchChiefContextBreakdown } from "../../api/cairn-client";
import type { MessageArrival } from "../../api/types";
import { t } from "../../i18n";
import { animateLayout } from "../../lib/animate-layout";
import { hasMarkdownList } from "../../lib/composer-doc";
import { draftScopeForView } from "../../lib/composer-drafts";
import { lastSentConversationText } from "../../lib/composer-recall";
import { extractMessageText, isPureSystemNoise, phaseTone } from "../../lib/format";
import { pendingQuestions } from "../../lib/pending-question";
import { isPhone } from "../../lib/phone";
import { SHORTCUTS } from "../../lib/shortcuts";
import {
  bindStagePortalRuntime,
  createInitialStagePortalState,
  createStageHoverTracker,
  decideStageSwipe,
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
import { submitStagePortalDraft, syncViewForStageTail } from "../../lib/stage-portal-actions";
import { latestSpokenReplyFromTranscript } from "../../lib/voice-conversation";
import { markActiveShortcutTarget } from "../../lib/window-shortcuts";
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
  quotedSnippet,
  rightExpanded,
  rightOpen,
  sameView,
  searchOpen,
  sendingMessage,
  settingsOpen,
  settledQuestions,
  shortcutsOpen,
  sidebarLaidWidth,
  stopActiveRun,
  currentModelMeta,
  selectedModelChoice,
  selectedModelLabel,
  toggleRightExpanded,
} from "../../store/app-store";
import { createScopedComposer } from "../../lib/use-scoped-composer";
import { AppScroll } from "../../ui/app-scroll";
import { FloatingSurface, OnDarkBackdrop } from "../../ui/floating-primitives";
import { LoadingLine, ShimmerText } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { rightExpandSlide, rightSlide, sidebarSlide } from "../../ui/panel-slide";
import { ContextRing } from "../../ui/primitives";
import { Reveal } from "../../ui/reveal";
import { FILL, glassOverPage, mediaOverlayGlassStyle } from "../../ui/surface-tokens";
import { MEASURE } from "../../ui/typography-tokens";
import { renderAnnotateGlassPill } from "../preview/AnnotatedPage";
import { ComposerSuggestionPanel } from "../conversation/ComposerSuggestions";
import {
  createManagedComposer,
  ModelPickerPopover,
  registerStageComposer,
} from "../conversation/ConversationComposer";
import { ComposerPlusMenu } from "../conversation/ConversationMenus";
import { AssistantReply, LiveReply } from "../conversation/ConversationMessageParts";
import { UserBubble } from "../conversation/MessageAttachments";
import { createConversationFoot } from "../conversation/conversation-foot";
import { QuestionPanel } from "../conversation/QuestionPanel";
import { createMessageBox, MessageBox } from "../conversation/message-box";

const TAIL_MESSAGE_LIMIT = 14;
const WARM_PLACEHOLDER_SURFACE: StageSurface = {
  kind: "panel",
  key: "__warm__",
  expandOnHover: true,
  canScroll: true,
  attachmentId: null,
  todoId: null,
};

export function StageCoordinatorPortal() {
  const dockHeight = signal(68);
  const portalHeight = signal(820);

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
  const warmed = signal(false);
  const portalVisible = () => Boolean(surface());
  const portalMounted = () => portalVisible() || warmed();
  const activeOrWarmSurface = () => surface() ?? WARM_PLACEHOLDER_SURFACE;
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

  const { asked, question, activeQuestion } = createConversationFoot(() => ({
    waiting:
      showsTargetMessages() && targetView().kind !== "worker"
        ? pendingQuestions(messages(), settledQuestions()).map((card) => ({ card, threadId: null }))
        : [],
    quick: true,
    replies: [],
  }));
  const pendingNotesCount = () => pendingAttachments().filter((a) => Boolean(a.note)).length;

  const isAnnotatingCurrent = () => {
    const s = surface();
    return Boolean(s?.attachmentId && annotating() === s.attachmentId);
  };

  let managed!: ReturnType<typeof createManagedComposer>;
  const box = createMessageBox({
    startWidth: 708,
    ids: { bar: "stage-portal-composer", input: "stage-portal-input", buttons: "stage-portal" },
    shortcuts: { id: () => "stage-portal", kind: "conversation", live: () => Boolean(surface()) },
    scope: targetDraftScope,
    editor: (keys) => {
      managed = createManagedComposer(
        keys.submit,
        keys.queue,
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
      return managed.composer;
    },
    files: createScopedComposer(),
    quoted: quotedSnippet,
    selectionSource: () => "main",
    question: () => (surface() && portalState().dock === "full" ? question() : null),
    suggestions: {
      quiet: () => activeQuestion() !== null,
      pickModel: () => stageModelPickerOpen.set(true),
    },
    model: () => ({
      label: selectedModelLabel() || t("modelPicker.emptyDefault"),
      chosen: Boolean(selectedModelChoice()),
      thinkingLevels: currentModelMeta()?.thinkingLevels,
    }),
    hasContext: () => Boolean(conversationContext()),
    placeholder: () => {
      if (targetView().kind === "worker") return t("stagePortal.placeholderWorker");
      const name = targetProjectName();
      return name ? t("stagePortal.placeholderProject", { name }) : t("stagePortal.placeholderDefault");
    },
    covered: blockingModalOpen,
    running: () => targetRunning(),
    sending: sendingMessage,
    send: (mode) => submitDraft(mode),
    stop: () => stopActiveRun(),
    spoken: () =>
      latestSpokenReplyFromTranscript({
        isOar: false,
        oarItems: [],
        messages: messages(),
        extractText: (raw) => extractMessageText(visibleReply(raw)),
      }),
    writing: liveStreamText,
    focus: () => expandAndFocus(),
    focused: () => isEditorFocusedInFullDock(),
  });
  const { composer, voice, canSend, hasDraft: hasUnsent, bridge: questionBridge, width: composerWidth } = box;
  const { currentDraftScope, sendAndEmpty, clearCurrentDraft } = managed;
  const suggestions = box.suggestions!;
  const draft = composer.text;

  const popoverOpen = () =>
    plusOpen() || stageModelPickerOpen() || suggestions.activeKey() !== null;

  const isAnyEditorFocused = () =>
    Boolean(composer.editor.isFocused) ||
    questionBridge.editorFocused() ||
    Boolean(questionBridge.editor.editor.isFocused);

  const isEditorFocusedInFullDock = () =>
    inputFocused() ||
    (untracked(portalState).dock === "full" && isAnyEditorFocused());

  const pinGuards = (): StagePinGuards => ({
    inputFocused: isEditorFocusedInFullDock() || questionInteracted(),
    popoverOpen: popoverOpen(),
    hoveringDock: hoveringDock(),
    tailOpen: portalState().tailOpen,
    annotating: isAnnotatingCurrent(),
  });

  const tailMounted = signal(false);
  const dispatch = (action: StagePortalAction, guardsOverride?: StagePinGuards) => {
    const prev = untracked(portalState);
    const next = reduceStagePortal(prev, action, guardsOverride ?? untracked(pinGuards));
    if (
      next.dock === prev.dock &&
      next.tailOpen === prev.tailOpen &&
      next.unreadReply === prev.unreadReply &&
      next.userCollapsed === prev.userCollapsed
    ) {
      return;
    }
    if (next.tailOpen) tailMounted.set(true);
    if (next.dock !== prev.dock || next.tailOpen !== prev.tailOpen) {
      animateLayout("dock");
    }
    portalState.set(next);
  };

  const hoverTracker = createStageHoverTracker({
    delayMs: 180,
    onEnter: () => {
      if (!untracked(surface) || untracked(isAnnotatingCurrent)) return;
      hoveringDock.set(true);
      if (untracked(portalState).dock === "compact" && activeOrWarmSurface().expandOnHover) {
        dispatch({ type: "hover-enter" });
      }
    },
    onLeave: () => {
      if (!untracked(surface)) return;
      hoveringDock.set(false);
      if (activeOrWarmSurface().expandOnHover) {
        dispatch(
          { type: "hover-leave" },
          { ...untracked(pinGuards), hoveringDock: false },
        );
      }
    },
  });
  cleanup(() => hoverTracker.reset());

  const enterDock = () => hoverTracker.enter("dock");
  const leaveDock = () => hoverTracker.leave("dock");
  const enterQuestion = () => hoverTracker.enter("question");
  const leaveQuestion = () => hoverTracker.leave("question");

  const blurAndRetractIfClickOnly = () => {
    hoverTracker.reset();
    inputFocused.set(false);
    questionInteracted.set(false);
    hoveringDock.set(false);
    if (composer.editor.isFocused) composer.editor.blur();
    if (questionBridge.editor.editor.isFocused || untracked(questionBridge.editorFocused)) {
      questionBridge.blurEditor();
    }
    if (untracked(surface)) {
      dispatch({ type: "retract" }, { ...untracked(pinGuards), inputFocused: false, hoveringDock: false });
    }
  };

  const expandAndFocus = () => {
    hoverTracker.cancelLeave();
    dispatch({ type: "expand-and-focus" });
    inputFocused.set(true);
    markActiveShortcutTarget("stage-portal");
    queueMicrotask(() => {
      if (!untracked(questionBridge.editingQuestion)) composer.editor.focus();
    });
  };

  const openTail = () => {
    syncViewForStageTail(untracked(targetView));
    dispatch({ type: "open-tail" });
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
      hoverTracker.reset();
      composer.editor.blur();
      if (questionBridge.editor.editor.isFocused || untracked(questionBridge.editorFocused)) {
        questionBridge.blurEditor();
      }
      inputFocused.set(false);
      questionInteracted.set(false);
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

  const needsYou = () => asked() !== null;
  const compactLabel = () => {
    if (needsYou()) return t("stagePortal.compactNeedsYou");
    if (targetRunning()) return t("stagePortal.compactRunning");
    if (portalState().unreadReply) return t("stagePortal.compactNewReply");
    if (hasUnsent()) return t("stagePortal.compactDraft");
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

  const portalState = linkedSignal<StagePortalState>(() => {
    void surfaceKey();
    prevRunning = untracked(targetRunning);
    prevAssistantKey = untracked(lastAssistantText)?.id ?? "";
    return createInitialStagePortalState();
  });

  const questionShown = () =>
    portalVisible() && portalState().dock === "full" && !isAnnotatingCurrent() ? question() : null;

  const activeQuestionKey = computed(() => {
    const q = questionShown();
    if (!q || q.collapsed()) return null;
    return q.card.requestId;
  });

  const questionInteracted = linkedSignal(() => {
    void surfaceKey();
    void activeQuestionKey();
    return false;
  });

  effect(() => {
    void surfaceKey();
    hoverTracker.reset();
  });

  effect(() => {
    if (questionShown() === null) hoverTracker.drop("question");
  });

  cleanup(
    bindStagePortalRuntime({
      active: () => Boolean(surface()),
      tailOpen: () => Boolean(surface()) && portalState().tailOpen,
      capturingKeys: () =>
        Boolean(surface()) &&
        (inputFocused() ||
          (portalState().dock === "full" && isAnyEditorFocused()) ||
          popoverOpen() ||
          portalState().tailOpen),
    }),
  );

  const addedByOwner = () => pendingAttachments().length + questionBridge.attachments().length + (quotedSnippet() ? 1 : 0);
  let addedSeen = { key: untracked(surfaceKey), scope: untracked(targetDraftScope), count: untracked(addedByOwner) };
  effect(() => {
    const now = { key: surfaceKey(), scope: targetDraftScope(), count: addedByOwner() };
    const grew = now.key !== null && now.key === addedSeen.key && now.scope === addedSeen.scope && now.count > addedSeen.count;
    addedSeen = now;
    if (!grew) return;
    queueMicrotask(() => {
      if (untracked(surface)) dispatch({ type: "owner-added-content" });
    });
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
        onScroll: (event) => dispatch({ type: "scroll", deltaY: event.deltaY }),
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
  });

  const stageEscapeAction = () =>
    resolveStageEscapeAction({
      popoverOpen: plusOpen() || stageModelPickerOpen(),
      hasQuestion: portalState().dock === "full" && Boolean(activeQuestion()?.canDismiss()),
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
            if (untracked(questionBridge.editingQuestion)) return;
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
          if (untracked(surface)) box.onFileDrop(e);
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
              <FloatingSurface
                preset="popover"
                testID="stage-portal-tail-popover"
                style={activeOrWarmSurface().kind === "media" ? mediaOverlayGlassStyle() : glassOverPage()}
                class="w-full"
              >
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

          <OnDarkBackdrop.Provider value={activeOrWarmSurface().kind === "media"}>
          <If when={questionShown()}>
            {(session) => (
              <View
                class="pb-1.5"
                style={session().collapsed() ? { pointerEvents: "box-none" } : undefined}
                onMouseEnter={enterQuestion}
                onMouseLeave={leaveQuestion}
                onTouchStartCapture={() => {
                  if (!session().collapsed()) questionInteracted.set(true);
                }}
              >
                <QuestionPanel
                  session={session()}
                  live={questionBridge.editingQuestion()}
                  composerFocused={questionBridge.editorFocused()}
                  chatHasDraft={questionBridge.chatHasDraft()}
                  hasQuestionDraft={questionBridge.hasQuestionDraft()}
                  onReturnToOptions={questionBridge.blurEditor}
                  onActivateQuestionMode={questionBridge.activateQuestionMode}
                  onToggleCollapse={questionBridge.toggleMode}
                  onCollapsedPillEnter={enterQuestion}
                  onCollapsedPillLeave={leaveQuestion}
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
          </OnDarkBackdrop.Provider>

          <View
            class="min-h-11 justify-end"
            style={{ pointerEvents: "box-none" }}
            onMouseEnter={enterDock}
            onMouseLeave={leaveDock}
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
                    const primaryTone = () => (isDark() ? "text-white" : "text-foreground");
                    const mutedTone = () => (isDark() ? "text-white/75" : "text-muted-foreground");
                    const isShimmer = () => targetRunning() && !needsYou();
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
                          class="h-8 flex-row items-center"
                        >
                          <Button
                            testID="stage-portal-compact-btn"
                            accessibilityLabel={t("stagePortal.expandDockLabel")}
                            onMouseEnter={enterDock}
                            onMouseMove={handleDockSwipeMove}
                            onMouseUp={resetSwipe}
                            onPress={() => {
                              if (!question() && (needsYou() || targetRunning() || portalState().unreadReply)) openTail();
                              else expandAndFocus();
                            }}
                            class={`h-8 flex-row items-center gap-2 rounded-full pl-3.5 ${
                              showHistory() ? "pr-2.5" : "pr-3.5"
                            } ${isDark() ? "hover:bg-white/[0.2]" : "hover:bg-foreground/[0.055]"} active:bg-foreground/[0.14]`}
                          >
                            <If when={needsYou()}>
                              <View testID="stage-portal-needs-you-dot" class="h-1.5 w-1.5 shrink-0 rounded-full bg-status-waiting" />
                            </If>
                            <If
                              when={isShimmer()}
                              else={
                                <Text
                                  class={`shrink text-[12px] font-medium ${primaryTone()}`}
                                  style={{ numberOfLines: 1, maxWidth: 320, userSelect: "none" }}
                                >
                                  {compactLabel()}
                                </Text>
                              }
                            >
                              <ShimmerText class={`text-[12px] font-medium ${isDark() ? "text-white" : ""}`}>
                                {compactLabel()}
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
            <OnDarkBackdrop.Provider value={activeOrWarmSurface().kind === "media"}>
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
              <MessageBox
                box={box}
                leading={
                  <ComposerPlusMenu
                    quiet={false}
                    popupWidth={composerWidth()}
                    composer={box.bar}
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
            </View>
            </OnDarkBackdrop.Provider>
          </If>
          </View>
        </View>
      </View>
    </If>
  );
}
