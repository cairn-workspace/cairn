import {
  cleanup,
  computed,
  effect,
  keymap,
  type ScrollRef,
  Text,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import type { CairnMessage, MessageArrival } from "../api/types";
import { t } from "../i18n";
import { parseSideChatCommand } from "../lib/btw-command";
import { clearLiveDraft, getLiveDraft, liveDraftByScope, setLiveDraft } from "../lib/composer-draft-sync";
import { shouldClearPersistedDraft, shouldRestoreDraftText } from "../lib/composer-shared-behavior";
import { extractMessageText, isPureSystemNoise, phaseTone } from "../lib/format";
import { firstPendingQuestion } from "../lib/pending-question";
import { SHORTCUTS } from "../lib/shortcuts";
import {
  applyStageContextToBody,
  draftScopeForStageTarget,
  reduceStagePortalEscape,
} from "../lib/stage-portal";
import { groupOarRecords, visibleReply } from "../lib/work-trace";
import {
  activeRun,
  activeStageContext,
  activeTodos,
  activeView,
  annotating,
  collapseStagePortal,
  dismissStageContext,
  ensureTaskThreadLoaded,
  liveActivity,
  liveStreamText,
  liveStreamThinking,
  loadPortalCoordinatorMessages,
  mediaViewer,
  messages,
  messagesError,
  messagesLoading,
  openSideChatTab,
  openStagePortalCompose,
  pendingAttachments,
  portalCoordinatorError,
  portalCoordinatorLoading,
  portalCoordinatorMessages,
  resetStagePortalState,
  resolvedStagePortalTarget,
  restoreStageContext,
  rightExpanded,
  sendingMessage,
  setStagePortalTarget,
  settledQuestions,
  showToast,
  sidebarLaidWidth,
  sidebarOpen,
  stagePortalActive,
  stagePortalContextDismissedKey,
  stagePortalFocusTick,
  stagePortalMode,
  stopActiveRun,
  stopTaskThreadRun,
  submitMessageToTarget,
  taskThreadOf,
  toggleStagePortalPeek,
  uploadPastedFiles,
  type MessageDeliveryTarget,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { createComposerEditor } from "../ui/composer-editor";
import { InlineError } from "../ui/feedback";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { KeyCaps } from "../ui/key-cap";
import { LoadingLine, ShimmerText } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { SegmentButton } from "../ui/option-row";
import { StatusDot } from "../ui/primitives";
import { FILL, glassOverPage } from "../ui/surface-tokens";
import { AssistantReply, LiveReply } from "./ConversationMessageParts";
import { createHostDraftManager, createHostVoiceInput, ModelPickerPopover, TaskModelPicker } from "./ConversationComposer";
import { PendingAttachments, UserBubble } from "./MessageAttachments";
import { SharedComposerShell } from "./SharedComposerShell";
import { WorkTraceDisclosure } from "./WorkTrace";

const PEEK_MESSAGE_LIMIT = 16;

function visibleChiefList(list: readonly CairnMessage[]): CairnMessage[] {
  return list
    .filter((m) => !isPureSystemNoise(m))
    .filter((m) => {
      const text = extractMessageText(m.role === "user" ? m.content : visibleReply(m.content)).trim();
      return text.length > 0;
    })
    .slice(-PEEK_MESSAGE_LIMIT);
}

export function StageCoordinatorPortal() {
  const active = () => stagePortalActive();
  const mode = () => stagePortalMode();
  const ctx = () => activeStageContext();
  const workerTodoId = () => ctx()?.workerTodoId ?? null;
  const workerTodo = () => {
    const id = workerTodoId();
    return id ? (activeTodos().find((todo) => todo.id === id) ?? null) : null;
  };
  const targetKind = () => resolvedStagePortalTarget();
  const draftScope = () => draftScopeForStageTarget(targetKind(), workerTodoId());
  const contextDismissed = () => {
    const current = ctx();
    return !current || stagePortalContextDismissedKey() === current.key;
  };

  const draftSource = Symbol("stage-portal");
  let sendingState: { scope: string; words: string } | null = null;
  let peekScrollRef: ScrollRef | undefined;

  const draftManager = createHostDraftManager((scope, content) => {
    if (untracked(draftScope) !== scope) return;
    const shown = sendingState?.scope === scope && content === sendingState.words ? "" : content;
    setLiveDraft(scope, shown, draftSource);
    if (untracked(composer.text) === shown) return;
    composer.setText(shown);
  });
  cleanup(() => draftManager.dispose());

  const coordinatorRunning = () =>
    Boolean(activeRun() && (activeRun() as { phase?: string }).phase !== "holding_updates") ||
    liveStreamText().length > 0 ||
    liveStreamThinking() ||
    liveActivity().length > 0;

  const workerRunning = () => {
    const todo = workerTodo();
    return Boolean(todo?.oarSessionId) && phaseTone(todo?.phase) === "running";
  };

  const isTargetRunning = () => (targetKind() === "worker" ? workerRunning() : coordinatorRunning());

  const coordinatorWaiting = computed(() =>
    activeView().kind === "coordinator" && firstPendingQuestion(messages(), settledQuestions()) !== null,
  );

  const statusTone = (): "running" | "waiting" | "neutral" => {
    if (coordinatorWaiting()) return "waiting";
    if (isTargetRunning()) return "running";
    return "neutral";
  };

  const readyAttachmentsCount = () =>
    pendingAttachments().filter((a) => !a.uploading && !a.error && Boolean(a.token)).length;

  const draftNotesCount = () => pendingAttachments().filter((a) => Boolean(a.note)).length;

  const canSend = () => composer.text().trim().length > 0 || readyAttachmentsCount() > 0;

  const sendDraft = async (arrivalOverride?: MessageArrival) => {
    if (!active() || !canSend() || sendingMessage()) return;
    const scope = untracked(draftScope);
    const words = untracked(composer.text);
    const target = untracked(targetKind);
    const todoId = untracked(workerTodoId);
    const currentCtx = untracked(ctx);

    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      sendingState = { scope, words };
      composer.setText("");
      clearLiveDraft(scope, draftSource);
      const ok = await openSideChatTab({ initialPrompt: sideChat.question, scope });
      sendingState = null;
      const after = { ok, currentText: untracked(composer.text) };
      if (shouldClearPersistedDraft(after)) void draftManager.clear(scope);
      else if (shouldRestoreDraftText(after)) {
        composer.setText(words);
        setLiveDraft(scope, words, draftSource);
        draftManager.edit(scope, words);
      }
      return;
    }

    const hasNoteForCurrentFile =
      Boolean(currentCtx?.fileName) &&
      pendingAttachments().some((a) => Boolean(a.note) && a.fileName === currentCtx?.fileName);
    const body = applyStageContextToBody(words, currentCtx, {
      dismissed: untracked(contextDismissed),
      hasNoteForCurrentFile,
    });
    const deliveryTarget: MessageDeliveryTarget =
      target === "worker" && todoId ? { kind: "worker", todoId } : { kind: "coordinator" };
    const defaultArrival: MessageArrival = deliveryTarget.kind === "worker" ? "steer" : "interrupt";
    const arrival: MessageArrival | undefined = isTargetRunning() ? (arrivalOverride ?? defaultArrival) : undefined;

    sendingState = { scope, words };
    composer.setText("");
    clearLiveDraft(scope, draftSource);
    const ok = await submitMessageToTarget(deliveryTarget, body, arrival);
    sendingState = null;

    const after = { ok, currentText: untracked(composer.text) };
    if (shouldClearPersistedDraft(after)) {
      void draftManager.clear(scope);
      showToast(
        deliveryTarget.kind === "worker" ? t("stagePortal.sentToWorker") : t("stagePortal.sentToCoordinator"),
      );
    } else if (shouldRestoreDraftText(after)) {
      composer.setText(words);
      setLiveDraft(scope, words, draftSource);
      draftManager.edit(scope, words);
    }
  };

  const composer = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    (next) => {
      const scope = untracked(draftScope);
      if (next === "" && sendingState?.scope === scope) return;
      setLiveDraft(scope, next, draftSource);
      draftManager.edit(scope, next);
    },
    () => {
      if (!untracked(voice.active)) void sendDraft("queue");
    },
  );

  const voice = createHostVoiceInput(composer.editor, "stage-portal-voice-open-settings");
  cleanup(voice.leave);

  // Sync draft when stage opens, target switches, or main composer updates liveDraftByScope
  effect(() => {
    const isActive = active();
    const scope = draftScope();
    if (!isActive) return;
    queueMicrotask(() => {
      if (!untracked(active) || untracked(draftScope) !== scope) return;
      const shared = getLiveDraft(scope);
      if (shared !== undefined && untracked(composer.text) !== shared) {
        composer.setText(shared);
      }
      void draftManager.activate(scope);
    });
  });

  effect(() => {
    const scope = draftScope();
    const shared = liveDraftByScope()[scope];
    if (!shared || shared.source === draftSource) return;
    if (sendingState?.scope === scope && shared.content === sendingState.words) return;
    if (composer.editor.isFocused) return;
    if (untracked(composer.text) !== shared.content) {
      queueMicrotask(() => {
        const latest = untracked(liveDraftByScope)[scope];
        if (!latest || latest.source === draftSource || composer.editor.isFocused) return;
        if (untracked(composer.text) !== latest.content) {
          composer.setText(latest.content);
        }
      });
    }
  });

  // Reset portal mode to idle when leaving Stage (preserves drafts!)
  effect(() => {
    if (!active()) {
      queueMicrotask(() => {
        if (!untracked(active)) {
          voice.leave();
          resetStagePortalState();
        }
      });
    }
  });

  // Enforce WorkerTargetRequiresWorkerStage when switching surfaces
  effect(() => {
    const id = workerTodoId();
    if (id === null && targetKind() === "worker") {
      queueMicrotask(() => {
        if (untracked(workerTodoId) === null) setStagePortalTarget("coordinator");
      });
    }
  });

  // Focus editor whenever focus tick bumps while open
  effect(() => {
    const tick = stagePortalFocusTick();
    if (!active() || mode() === "idle" || tick === 0) return;
    setTimeout(() => {
      if (untracked(active) && untracked(mode) !== "idle") composer.editor.focus();
    }, 0);
  });

  // Hydrate Peek conversation when Peek opens
  effect(() => {
    if (!active() || mode() !== "peek") return;
    const target = targetKind();
    const todoId = workerTodoId();
    if (target === "worker" && todoId) {
      untracked(() => void ensureTaskThreadLoaded(todoId));
      return;
    }
    if (activeView().kind !== "coordinator") {
      untracked(() => void loadPortalCoordinatorMessages());
    }
  });

  // Escape LIFO stack while portal is expanded (annotating takes precedence)
  effect(() => {
    if (!active() || mode() === "idle" || annotating() !== null) return;
    cleanup(
      keymap.bind(
        {
          escape: () => {
            const next = reduceStagePortalEscape({
              editingNote: false,
              annotating: annotating() !== null,
              stageActive: active(),
              portalMode: mode(),
            });
            if (next.action === "collapse-peek") {
              stagePortalMode.set("compose");
            } else if (next.action === "collapse-compose") {
              composer.editor.blur();
              collapseStagePortal();
            }
          },
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  const coordinatorPeekList = computed(() => {
    const list = activeView().kind === "coordinator" ? messages() : portalCoordinatorMessages();
    return visibleChiefList(list);
  });

  const workerPeekThread = () => {
    const id = workerTodoId();
    return id ? taskThreadOf(id) : null;
  };

  const workerGroupedOar = computed(() => {
    const thread = workerPeekThread();
    if (!thread) return [];
    return groupOarRecords(thread.records, workerRunning()).slice(-PEEK_MESSAGE_LIMIT);
  });

  const latestReplyPreview = computed(() => {
    if (targetKind() === "worker") {
      const thread = workerPeekThread();
      if (!thread) return "";
      const lastOar = workerGroupedOar().findLast((item) => item.kind === "assistant");
      if (lastOar && lastOar.kind === "assistant") return lastOar.text.trim();
      const lastMsg = visibleChiefList(thread.messages).findLast((m) => m.role === "assistant");
      return lastMsg ? extractMessageText(visibleReply(lastMsg.content)).trim() : "";
    }
    if (liveStreamText().trim().length > 0) return liveStreamText().trim();
    if (liveActivity().trim().length > 0) return liveActivity().trim();
    const last = coordinatorPeekList().findLast((m) => m.role === "assistant");
    return last ? extractMessageText(visibleReply(last.content)).trim() : "";
  });

  // Keep Peek scrolled to latest when messages grow
  effect(() => {
    if (!active() || mode() !== "peek") return;
    void coordinatorPeekList().length;
    void workerGroupedOar().length;
    void liveStreamText().length;
    setTimeout(() => peekScrollRef?.scrollToEnd({ animated: false }), 20);
  });

  const restoreSplitView = () => {
    if (mediaViewer()) mediaViewer.set(null);
    if (rightExpanded()) rightExpanded.set(false);
    collapseStagePortal();
  };

  const isAnnotatingHere = () => annotating() !== null;

  const idleHintText = () => {
    if (isAnnotatingHere()) {
      return ctx()?.surface === "media" ? t("annotate.hintPicture") : t("annotate.hintPage");
    }
    if (coordinatorWaiting()) return t("stagePortal.idleWaiting");
    if (isTargetRunning()) return liveActivity().trim() || t("stagePortal.idleRunning");
    return workerTodoId() ? t("stagePortal.idleWorkerPlaceholder") : t("stagePortal.idlePlaceholder");
  };

  const composerPlaceholder = () => {
    if (voice.active()) return t("convPane.placeholderListening");
    return targetKind() === "worker"
      ? t("stagePortal.placeholderWorker")
      : t("stagePortal.placeholderCoordinator");
  };

  const peekHeading = () => {
    if (targetKind() === "worker" && workerTodo()) {
      return t("stagePortal.targetWorkerNamed", { title: workerTodo()!.title });
    }
    return t("stagePortal.peekTitleCoordinator");
  };

  const handleStop = () => {
    if (targetKind() === "worker" && workerTodoId()) {
      void stopTaskThreadRun(workerTodoId()!);
      return;
    }
    void stopActiveRun();
  };

  const stageLeftInset = () => (!mediaViewer() && rightExpanded() && sidebarOpen() ? sidebarLaidWidth() : 0);

  return (
    <If when={active()}>
      <View
        testID="stage-portal-root"
        style={{ position: "absolute", left: stageLeftInset(), right: 0, bottom: 14, pointerEvents: "box-none" }}
        class="items-center gap-2 px-4"
      >
        <If when={mode() === "peek"}>
          <FloatingSurface
            preset="sheet"
            testID="stage-portal-peek-sheet"
            style={glassOverPage()}
            class="w-full max-w-[660px]"
          >
            <View class="h-10 flex-row items-center gap-2 border-b-[0.5px] border-hairline px-3.5">
              <StatusDot tone={statusTone()} size={7} />
              <Text class="shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {peekHeading()}
              </Text>
              <Text class="shrink-0 text-[12px] text-muted-foreground">{t("stagePortal.peekSubtitle")}</Text>
              <View class="flex-1" />
              <Button
                testID="stage-portal-restore-split"
                onPress={restoreSplitView}
                class={`h-7 flex-row items-center gap-1 rounded-full px-2.5 ${FILL.idle}`}
              >
                <Icon name="minimize" size={12} tone="muted" />
                <Text class="text-[12px] text-muted-foreground">{t("stagePortal.restoreSplit")}</Text>
              </Button>
              <Button
                testID="stage-portal-peek-close"
                accessibilityLabel={t("stagePortal.peekClose")}
                onPress={() => stagePortalMode.set("compose")}
                class={`h-7 flex-row items-center gap-1 rounded-full px-2.5 ${FILL.idle}`}
              >
                <Text class="text-[12px] text-muted-foreground">{t("stagePortal.collapse")}</Text>
              </Button>
            </View>
            <AppScroll
              testID="stage-portal-peek-scroll"
              ref={(ref: ScrollRef) => {
                peekScrollRef = ref;
              }}
              style={{ maxHeight: 280 }}
              contentClass="px-3.5 py-3 gap-3"
            >
              <If when={targetKind() === "coordinator"}>
                <If when={activeView().kind === "coordinator" ? messagesLoading() : portalCoordinatorLoading()}>
                  <LoadingLine label={t("stagePortal.peekLoading")} />
                </If>
                <If when={activeView().kind === "coordinator" ? messagesError() : portalCoordinatorError()}>
                  {(err) => (
                    <InlineError
                      compact
                      testID="stage-portal-peek-error"
                      message={t("stagePortal.peekLoadFailed")}
                      detail={err()}
                      onRetry={() => void loadPortalCoordinatorMessages()}
                    />
                  )}
                </If>
                <If when={coordinatorPeekList().length === 0 && !liveStreamText() && !liveStreamThinking()}>
                  <Text class="py-4 text-center text-[13px] text-muted-foreground">{t("stagePortal.peekEmpty")}</Text>
                </If>
                <Each of={coordinatorPeekList()} key={(m) => m.id}>
                  {(msg) => {
                    const isUser = () => msg().role === "user";
                    const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                    return (
                      <View class={isUser() ? "items-end" : "items-start"}>
                        <If when={isUser()}>
                          <UserBubble text={text()} at={msg().createdAt} hideFooter />
                        </If>
                        <If when={!isUser() && text().length > 0}>
                          <AssistantReply text={text()} msgId={msg().id} at={msg().createdAt} />
                        </If>
                      </View>
                    );
                  }}
                </Each>
                <If when={liveStreamText().length > 0}>
                  <LiveReply text={liveStreamText()} />
                </If>
                <If when={liveStreamThinking() && liveStreamText().length === 0}>
                  <ShimmerText class="text-[13px] text-muted-foreground">{liveActivity().trim() || t("stagePortal.idleRunning")}</ShimmerText>
                </If>
              </If>
              <If when={targetKind() === "worker" && Boolean(workerTodoId())}>
                <If when={Boolean(workerPeekThread()?.recordsLoading || workerPeekThread()?.messagesLoading)}>
                  <LoadingLine label={t("stagePortal.peekLoading")} />
                </If>
                <If when={workerPeekThread()?.recordsError || workerPeekThread()?.messagesError}>
                  {(err) => (
                    <InlineError
                      compact
                      testID="stage-portal-worker-peek-error"
                      message={t("stagePortal.peekLoadFailed")}
                      detail={err()}
                      onRetry={() => {
                        const id = workerTodoId();
                        if (id) void ensureTaskThreadLoaded(id, { force: true });
                      }}
                    />
                  )}
                </If>
                <If when={workerGroupedOar().length > 0}>
                  <Each of={workerGroupedOar()} key={(item) => item.key}>
                    {(item) => (
                      <View class={item().kind === "user" ? "items-end" : "items-start"}>
                        <If when={item().kind === "user"}>
                          <UserBubble text={item().kind === "user" ? (item() as { text: string }).text : ""} hideFooter />
                        </If>
                        <If when={item().kind === "work"}>
                          <WorkTraceDisclosure
                            testID="stage-portal-worker-work"
                            steps={item().kind === "work" ? (item() as { steps: Parameters<typeof WorkTraceDisclosure>[0]["steps"] }).steps : []}
                            state={item().kind === "work" ? (item() as { state?: Parameters<typeof WorkTraceDisclosure>[0]["state"] }).state : undefined}
                            durationMs={item().kind === "work" ? (item() as { durationMs?: number }).durationMs : undefined}
                          />
                        </If>
                        <If when={item().kind === "assistant"}>
                          <AssistantReply
                            text={item().kind === "assistant" ? (item() as { text: string }).text : ""}
                            msgId={item().key}
                          />
                        </If>
                      </View>
                    )}
                  </Each>
                </If>
                <If when={workerGroupedOar().length === 0}>
                  <If when={visibleChiefList(workerPeekThread()?.messages ?? []).length === 0}>
                    <Text class="py-4 text-center text-[13px] text-muted-foreground">{t("stagePortal.peekEmpty")}</Text>
                  </If>
                  <Each of={visibleChiefList(workerPeekThread()?.messages ?? [])} key={(m) => m.id}>
                    {(msg) => {
                      const isUser = () => msg().role === "user";
                      const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                      return (
                        <View class={isUser() ? "items-end" : "items-start"}>
                          <If when={isUser()}>
                            <UserBubble text={text()} at={msg().createdAt} hideFooter />
                          </If>
                          <If when={!isUser() && text().length > 0}>
                            <AssistantReply text={text()} msgId={msg().id} at={msg().createdAt} />
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>
              </If>
            </AppScroll>
          </FloatingSurface>
        </If>

        <If when={mode() === "compose" && (isTargetRunning() || coordinatorWaiting()) && latestReplyPreview().length > 0}>
          <FloatingSurface
            preset="pill"
            testID="stage-portal-live-pill"
            style={glassOverPage()}
            class="h-8 max-w-[660px] flex-row items-center gap-2 pl-3 pr-1.5"
          >
            <StatusDot tone={statusTone()} size={6} />
            <Text class="min-w-0 shrink text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
              {latestReplyPreview()}
            </Text>
            <Button
              testID="stage-portal-live-peek-btn"
              onPress={toggleStagePortalPeek}
              class={`h-6 shrink-0 items-center justify-center rounded-full px-2.5 ${FILL.selected}`}
            >
              <Text class="text-[12px] font-medium text-foreground">{t("stagePortal.openPeekFromBanner")}</Text>
            </Button>
          </FloatingSurface>
        </If>

        <If when={mode() === "idle"}>
          <FloatingSurface
            preset="pill"
            testID="stage-portal-idle-pill"
            style={glassOverPage()}
            class="h-[38px] max-w-[640px] flex-row items-center gap-2 pl-3 pr-1.5"
          >
            <Button
              testID="stage-portal-open-btn"
              accessibilityLabel={idleHintText()}
              onPress={openStagePortalCompose}
              class="h-7 min-w-0 shrink flex-row items-center gap-2 rounded-full pr-1"
            >
              <StatusDot tone={statusTone()} size={7} />
              <Text
                class={`min-w-0 shrink text-[13px] ${isAnnotatingHere() || isTargetRunning() || coordinatorWaiting() ? "font-medium text-foreground" : "text-muted-foreground"}`}
                style={{ numberOfLines: 1 }}
              >
                {idleHintText()}
              </Text>
            </Button>
            <If when={draftNotesCount() > 0}>
              <Button
                testID="stage-portal-note-badge"
                onPress={openStagePortalCompose}
                class="h-6 shrink-0 items-center justify-center rounded-full bg-primary px-2"
              >
                <Text class="text-[11px] font-medium text-primary-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                  {t("stagePortal.noteCount", { count: draftNotesCount() })}
                </Text>
              </Button>
            </If>
            <If when={isAnnotatingHere()}>
              <Button
                testID="stage-portal-annotate-done"
                onPress={() => annotating.set(null)}
                class={`h-7 shrink-0 items-center justify-center rounded-full px-3 ${FILL.selected}`}
              >
                <Text class="text-[13px] font-medium text-foreground">{t("annotate.done")}</Text>
              </Button>
            </If>
            <If when={!isAnnotatingHere()}>
              <Button
                testID="stage-portal-shortcut-chip"
                accessibilityLabel={t("shortcuts.nav.focusComposer")}
                onPress={openStagePortalCompose}
                class={`h-7 shrink-0 items-center justify-center rounded-full px-1.5 ${FILL.idle}`}
              >
                <KeyCaps keys={SHORTCUTS.focusComposer.keys} />
              </Button>
            </If>
          </FloatingSurface>
        </If>

        <If when={mode() !== "idle"}>
          <View testID="stage-portal-composer-wrap" class="w-full max-w-[660px]">
            <SharedComposerShell
              testID="stage-portal-composer"
              inputTestID="stage-portal-input"
              sendTestID="stage-portal-send-btn"
              stopTestID="stage-portal-stop-btn"
              micTestID="stage-portal-mic-btn"
              session={composer}
              placeholder={composerPlaceholder()}
              onPasteFiles={(paste) => void uploadPastedFiles(paste)}
              voice={voice}
              canSend={canSend()}
              busy={sendingMessage()}
              running={isTargetRunning()}
              singleRow={false}
              overPage
              autoFocus
              stopLabel={t("convPane.stopRun")}
              onSend={() => void sendDraft()}
              onStop={handleStop}
              header={
                <View class="gap-1.5">
                  <If when={ctx()}>
                    {(current) => (
                      <View class="flex-row items-center gap-1.5 px-1">
                        <If
                          when={!contextDismissed()}
                          else={
                            <Button
                              testID="stage-portal-context-restore"
                              onPress={restoreStageContext}
                              class={`h-6 flex-row items-center gap-1 rounded-full px-2.5 ${FILL.idle}`}
                            >
                              <Icon name="plus" size={12} tone="muted" />
                              <Text class="text-[12px] text-muted-foreground">{t("stagePortal.restoreContext")}</Text>
                            </Button>
                          }
                        >
                          <View
                            testID="stage-portal-context-chip"
                            class="max-w-full flex-row items-center gap-1.5 rounded-full bg-foreground/[0.06] py-0.5 pl-2.5 pr-1"
                          >
                            <Text class="shrink-0 text-[11px] text-muted-foreground">{t("stagePortal.contextPrefix")}</Text>
                            <Text class="min-w-0 shrink text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                              {current().label}
                            </Text>
                            <Button
                              testID="stage-portal-context-dismiss"
                              accessibilityLabel={t("stagePortal.dismissContext")}
                              onPress={() => dismissStageContext(current().key)}
                              class={`h-5 w-5 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
                            >
                              <Icon name="close" size={12} tone="muted" />
                            </Button>
                          </View>
                        </If>
                      </View>
                    )}
                  </If>
                  <If when={pendingAttachments().length > 0}>
                    <PendingAttachments files={pendingAttachments()} />
                  </If>
                </View>
              }
              leading={
                <View class="flex-row items-center gap-1">
                  <If when={Boolean(workerTodoId())}>
                    <View
                      testID="stage-portal-target-switch"
                      class="flex-row items-center gap-0.5 rounded-full bg-toolbar-track p-0.5"
                    >
                      <SegmentButton
                        testID="stage-portal-target-coordinator"
                        label={t("stagePortal.targetCoordinator")}
                        selected={targetKind() === "coordinator"}
                        size="sm"
                        shape="pill"
                        onPressDown={() => setStagePortalTarget("coordinator")}
                      />
                      <NativeTooltip text={workerTodo()?.title ?? t("stagePortal.targetWorker")}>
                        <SegmentButton
                          testID="stage-portal-target-worker"
                          label={t("stagePortal.targetWorker")}
                          selected={targetKind() === "worker"}
                          size="sm"
                          shape="pill"
                          onPressDown={() => setStagePortalTarget("worker")}
                        />
                      </NativeTooltip>
                    </View>
                  </If>
                  <NativeTooltip text={mode() === "peek" ? t("stagePortal.peekClose") : t("stagePortal.peekOpen")} keys={SHORTCUTS.peekStageChat.keys}>
                    <Button
                      testID="stage-portal-peek-toggle"
                      accessibilityLabel={mode() === "peek" ? t("stagePortal.peekClose") : t("stagePortal.peekOpen")}
                      onPress={toggleStagePortalPeek}
                      class={`h-7 flex-row items-center gap-1 rounded-full px-2.5 ${mode() === "peek" ? FILL.selected : FILL.idle}`}
                    >
                      <Icon name="message" size={12} tone={mode() === "peek" ? "fg" : "muted"} />
                      <Text class={`text-[12px] ${mode() === "peek" ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                        {mode() === "peek" ? t("stagePortal.peekClose") : t("stagePortal.peekOpen")}
                      </Text>
                    </Button>
                  </NativeTooltip>
                  <NativeTooltip text={t("stagePortal.collapse")} keys={["Esc"]}>
                    <Button
                      testID="stage-portal-collapse-btn"
                      accessibilityLabel={t("stagePortal.collapse")}
                      onPress={() => {
                        composer.editor.blur();
                        collapseStagePortal();
                      }}
                      class={`h-7 items-center justify-center rounded-full px-2 ${FILL.idle}`}
                    >
                      <Text class="text-[12px] text-muted-foreground">{t("stagePortal.collapse")}</Text>
                    </Button>
                  </NativeTooltip>
                </View>
              }
              controls={
                <If
                  when={targetKind() === "worker" ? workerTodoId() : null}
                  else={
                    <ModelPickerPopover
                      popoverTestID="stage-portal-model-browser"
                      triggerTestID="stage-portal-model-trigger"
                    />
                  }
                >
                  {(todoId) => <TaskModelPicker todoId={todoId()} />}
                </If>
              }
            />
          </View>
        </If>
      </View>
    </If>
  );
}
