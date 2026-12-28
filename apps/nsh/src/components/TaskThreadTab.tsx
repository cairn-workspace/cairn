import { MenuButton } from "../ui/menu-button";
import { dockFoot } from "../lib/phone";
import {
  cleanup,
  computed,
  effect,
  type ScrollEvent,
  type ScrollRef,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import type { MessageArrival } from "../api/types";
import { parseSideChatCommand } from "../lib/btw-command";
import { ComposerDraftManager } from "../lib/composer-drafts";
import { lastSentConversationText, lastSentOarText } from "../lib/composer-recall";
import { extractMessageText, isPureSystemNoise, phaseTone } from "../lib/format";
import { isGroupedUserPair, oarEntryGroupState, shouldShowTimeDivider } from "../lib/message-grouping";
import { markActiveShortcutTarget, registerShortcutTarget } from "../lib/window-shortcuts";
import { answerFor, pendingQuestionsForTask } from "../lib/pending-question";
import { approvalCard } from "../lib/approval";
import { drawnPagesOf } from "../lib/message-attachments";
import { t as tr } from "../i18n";
import { resolveTaskAccountState } from "../lib/task-account";
import { preparingLabel } from "../lib/task-standing";
import { createEndFollower, endInView, keepsHold, shouldFollowLayout, staysPinned } from "../lib/transcript-follow";
import { createVoiceInput } from "../lib/voice-input";
import {
  extractMessageWorkSteps,
  groupOarRecords,
  taskCheckoutBranch,
  messageDuration,
  visibleReply,
} from "../lib/work-trace";
import {
  activeTodos,
  answerQuestion,
  answerTaskApproval,
  bootstrapData,
  dismissQuestion,
  ensureTodoDetail,
  traceLocale,
  hostConfig,
  mediaViewer,
  messages,
  onboardingOpen,
  searchOpen,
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
  outboxForWorker,
  retryOfflineMessage,
  withdrawOfflineMessage,
  withdrawQueuedTaskThreadInput,
  taskThreadOf,
} from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { Icon } from "../ui/icons";
import { SkeletonMessages } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { NoticeCard } from "../ui/notice-card";
import { NativePressButton } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { Reveal } from "../ui/reveal";
import { taskMenuItems } from "../ui/task-menu";
import { TopBarScroll } from "../ui/top-bar";
import { TEXT_SELECTION_CLASS } from "../ui/surface-tokens";
import { TimeDivider } from "../ui/time-divider";
import { AssistantReply, OarRecordRow } from "./ConversationMessageParts";
import { UserBubble } from "./MessageAttachments";
import { OfflineOutboxList } from "./OfflineOutboxList";
import { createQuestionSession, QuestionActions, QuestionPanel, type QuestionSession } from "./QuestionPanel";
import { SharedComposerShell } from "./SharedComposerShell";
import { TaskAppCards } from "./TaskApp";
import { anchorTaskArtifacts } from "../lib/task-artifact-anchors";
import { PageCard } from "./MessageAttachments";
import { TaskLimitNotice } from "./TaskLimitNotice";
import { TaskBeforeLog } from "./TaskBeforeLog";
import {
  TaskThreadHandoffBanner,
  TaskThreadHelperTrace,
} from "./TaskThreadBanners";
import { taskOriginConversation } from "../lib/task-origin";
import {
  coordinatorOriginProps,
  TaskBranchAndPending,
  TaskFirstRequestMeta,
  taskOriginProps,
} from "./TaskOriginLink";
import { VoiceFallbackNotice } from "./VoiceControls";
import { TraceReconnecting, traceText, WorkTraceDisclosure } from "./WorkTrace";

export function TaskThreadTab(props: { todoId: string; active?: boolean }) {
  const todo = () => activeTodos().find((t) => t.id === props.todoId);
  effect(() => {
    void ensureTodoDetail(props.todoId);
  });
  const thread = () => taskThreadOf(props.todoId);
  const helper = () => thread().helperView;
  const isOar = () => Boolean(todo()?.oarSessionId);
  const running = () => Boolean(todo()?.oarSessionId) && phaseTone(todo()?.phase) === "running";
  const groupedOar = computed(() => groupOarRecords(thread().records, running()));
  const checkoutBranch = () => taskCheckoutBranch(thread().records);
  const taskOrigin = () => taskOriginConversation(todo(), bootstrapData(), traceLocale());
  const unechoedInputs = () =>
    thread().pendingInputs.filter((p) => p.sessionId === todo()?.oarSessionId);
  const offlineWorkerMessages = () => outboxForWorker(hostConfig(), props.todoId);
  const queuedOarInputs = () => {
    const sid = todo()?.oarSessionId;
    const session = thread().session;
    return sid && session?.id === sid ? (session.queuedInputs ?? []) : [];
  };
  const hasEarlier = () => (thread().records[0]?.globalSeq ?? 1) > 1;
  const visibleMessages = computed(() => thread().messages.filter((m) => !isPureSystemNoise(m)));
  const taskReplies = computed(() =>
    isOar()
      ? groupedOar().flatMap((item) => (item.kind === "assistant" ? [item.text] : []))
      : visibleMessages().flatMap((m) => (m.role === "assistant" ? [extractMessageText(visibleReply(m.content))] : [])),
  );
  const taskDrawnPages = computed(() => drawnPagesOf(taskReplies()));
  const anchoredArtifacts = computed(() => anchorTaskArtifacts(groupedOar(), thread().artifacts, taskReplies()));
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

  const composerHeight = signal(72);
  let scrollRef: ScrollRef | undefined;
  let pinned = true;
  let settling = false;
  let held = false;
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = { y: 0, height: 0 };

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
      return createQuestionSession(approvalCard(ask, tr("approval.title")), async (answers) => {
        const option = ask.options.find((one) => one.label === answers[0]?.choices?.[0]);
        if (option) await answerTaskApproval(ask.sessionId, ask.requestId, option.optionId, answers);
      });
    }
    const pending = pendingTaskCard();
    if (!pending) return null;
    return createQuestionSession(
      pending.card,
      (answers) => answerQuestion(pending.card.requestId, answers, pending.threadId),
      () => dismissQuestion(pending.card.requestId, pending.threadId),
      { onStartRevise: () => composer.editor.focus(), readDraft: () => untracked(composer.text) },
    );
  });
  const answerTaskQuestion = (session: QuestionSession) => {
    if (session.submit(untracked(composer.text))) {
      composer.setText("");
      void draftManager.clear(scope);
    }
  };

  const sendDraft = async (mode?: MessageArrival) => {
    const waiting = untracked(taskQuestion);
    if (waiting) {
      answerTaskQuestion(waiting);
      return;
    }
    const words = untracked(composer.text);
    if (!words.trim() || untracked(thread).sending) return;
    const sideChat = parseSideChatCommand(words);
    if (sideChat.isSideChat) {
      sendingWords = words;
      composer.setText("");
      const ok = await openSideChatTab({ initialPrompt: sideChat.question, scope });
      sendingWords = null;
      if (ok && !untracked(composer.text)) void draftManager.clear(scope);
      else if (!ok && !untracked(composer.text)) {
        composer.setText(words);
        draftManager.edit(scope, words);
      }
      return;
    }
    const arrival: MessageArrival | undefined = running() ? (mode ?? "steer") : undefined;
    pinned = true;
    held = false;
    sendingWords = words;
    composer.setText("");
    const ok = await sendTaskThreadMessage(props.todoId, words, arrival);
    sendingWords = null;
    if (ok && !untracked(composer.text)) {
      void draftManager.clear(scope);
    } else if (!ok && !untracked(composer.text)) {
      composer.setText(words);
      draftManager.edit(scope, words);
    }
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

  const onTranscriptScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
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
    else if (grew && !settling) scrollRef?.scrollToEnd({ animated: false });
  };

  effect(() => {
    const view = helper();
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevTailCount = 0;
      pinned = true;
      held = false;
    }
    const count = view
      ? view.records.length
      : thread().records.length + thread().messages.length + unechoedInputs().length;
    if (count === 0) return;
    const isInitial = prevTailCount === 0;
    prevTailCount = count;
    if (!pinned) return;
    settling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settling = false;
    }, 700);
    setTimeout(() => {
      if (!pinned) return;
      scrollRef?.scrollToEnd({ animated: !isInitial });
    }, 60);
  });

  let lastSpacerTop = 0;
  let lastComposerHeight = 68;
  const endFollower = createEndFollower(
    () => scrollRef?.scrollToEnd({ animated: false }),
    () => pinned && !held,
  );
  cleanup(() => {
    clearTimeout(settleTimer);
    endFollower.cancel();
  });

  const canSend = () => composer.text().trim().length > 0;
  const overlayOpen = () => Boolean(props.active === false || settingsOpen() || searchOpen() || mediaViewer() || onboardingOpen() || helper());
  const focusTaskComposer = () => {
    if (!helper()) composer.editor.focus();
  };
  const appendTaskComposer = (text: string) => {
    if (!text) return;
    composer.setText(`${composer.text()}${text}`);
    composer.editor.focus();
  };

  const shortcutTargetId = `task-thread:${props.todoId}`;
  cleanup(
    registerShortcutTarget({
      id: shortcutTargetId,
      kind: "task-thread",
      isOverlayOpen: overlayOpen,
      hasTextSelection: () => false,
      isComposerFocused: () => composer.editor.isFocused,
      focusComposer: focusTaskComposer,
      appendText: appendTaskComposer,
      activeQuestion: () => {
        if (props.active === false) return null;
        const session = taskQuestion();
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
    <View
      testID={`task-thread-tab-${props.todoId}`}
      focusable
      onFocus={() => markActiveShortcutTarget(shortcutTargetId)}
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
              onScroll={onTranscriptScroll}
              contentClass={`grow px-4 pb-4 gap-4 ${TEXT_SELECTION_CLASS}`}
              contentStyle={{ paddingTop: 8 }}
            >
              <If when={helper()}>
                <TaskThreadHelperTrace todoId={props.todoId} />
              </If>

              <If when={!helper() && isOar()}>
                <If when={thread().recordsLoading}>
                  <SkeletonMessages label={tr("taskThread.loadingOar")} />
                </If>
                <If when={thread().recordsError}>
                  <NoticeCard
                    tone="error"
                    title={tr("taskThread.oarError")}
                    detail={thread().recordsError ?? undefined}
                    action={{ testID: "task-thread-retry", label: tr("taskThread.retry"), onPress: () => void reloadTaskThread(props.todoId) }}
                  />
                </If>
                <If when={hasEarlier()}>
                  <Button
                    testID="load-earlier-records"
                    disabled={thread().earlierLoading}
                    onPress={() => {
                      pinned = false;
                      settling = false;
                      void loadEarlierTaskThreadRecords(props.todoId);
                    }}
                    class="self-center rounded-full px-3 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                  >
                    <Text class="text-[13px] text-muted-foreground">
                      {thread().earlierLoading ? traceText().loadingEarlier : traceText().loadEarlier}
                    </Text>
                  </Button>
                </If>
                <View class="gap-0">
                <Each of={groupedOar()} key={(item) => item.key}>
                  {(item, idx) => {
                    const group = computed(() => oarEntryGroupState(groupedOar(), idx(), taskOrigin() !== null));
                    return (
                      <View class={`w-full gap-2 ${idx() === 0 ? "" : group().groupedPrev ? "mt-1" : "mt-4"}`}>
                        <If when={group().showDivider}>
                          <TimeDivider at={item().at} />
                        </If>
                        <OarRecordRow
                          item={item()}
                          drawnPages={taskDrawnPages()}
                          groupState={group()}
                          coordinatorOrigin={taskOrigin()}
                        />
                        <TaskFirstRequestMeta show={() => group().isFirstUser} branch={checkoutBranch} />
                        <If when={(anchoredArtifacts().byItemKey.get(item().key)?.length ?? 0) > 0}>
                          <View class="w-full gap-2 pr-6">
                            <Each of={anchoredArtifacts().byItemKey.get(item().key) ?? []} key={(page) => page.key}>
                              {(page) => <PageCard part={page()} drawn />}
                            </Each>
                          </View>
                        </If>
                      </View>
                    );
                  }}
                </Each>
                </View>
                <TaskBranchAndPending branch={checkoutBranch} hasUser={() => groupedOar().some((entry) => entry.kind === "user")} pending={unechoedInputs} />
                <Each of={queuedOarInputs()} key={(q) => q.clientMessageId}>
                  {(q) => (
                    <View class="items-end">
                      <UserBubble
                        text={q().text}
                        at={q().at}
                        queued
                        queuedId={q().clientMessageId}
                        onSendNow={() => void sendQueuedTaskThreadInput(props.todoId, q())}
                        onWithdraw={() => void withdrawQueuedTaskThreadInput(props.todoId, q().clientMessageId)}
                      />
                    </View>
                  )}
                </Each>
                <OfflineOutboxList items={offlineWorkerMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
                <If when={thread().reconnecting}>
                  <TraceReconnecting />
                </If>
                <If when={anchoredArtifacts().unanchored.length > 0}>
                  <View class="w-full gap-2 pr-6">
                    <Each of={anchoredArtifacts().unanchored} key={(page) => page.key}>
                      {(page) => <PageCard part={page()} drawn />}
                    </Each>
                  </View>
                </If>
                <TaskAppCards todoIds={[props.todoId]} />
                <TaskThreadHandoffBanner todoId={props.todoId} todo={todo} />
                <TaskLimitNotice todo={todo} state={taskAccount} />
              </If>

              <If when={showBeforeLog()}>
                <View testID="task-before-log" class="w-full gap-5">
                  <If when={taskRequest()}>
                    {(request) => (
                      <View class="w-full items-end">
                        <UserBubble text={request()} origin={taskOriginProps(taskOrigin())} />
                      </View>
                    )}
                  </If>
                  <TaskBeforeLog todo={t()} />
                </View>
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
                    action={{ testID: "task-thread-retry", label: tr("taskThread.retry"), onPress: () => void reloadTaskThread(props.todoId) }}
                  />
                </If>
                <View class="gap-0">
                <Each of={visibleMessages()} key={(m) => m.id}>
                  {(msg, idx) => {
                    const isUser = () => msg().role === "user";
                    const firstUserIdx = () => visibleMessages().findIndex((m) => m.role === "user");
                    const isCoordMsg = () => {
                      if (!isUser()) return false;
                      const origin = msg().origin;
                      if (origin === "synthetic" || origin === "task-prompt" || origin === "coordinator") {
                        return true;
                      }
                      if (origin === "user") return false;
                      return idx() === firstUserIdx() && taskOrigin() !== null;
                    };
                    const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                    const workSteps = () => extractMessageWorkSteps(msg());
                    const prevMsg = () => visibleMessages()[idx() - 1];
                    const nextMsg = () => visibleMessages()[idx() + 1];
                    const showDivider = () => shouldShowTimeDivider(prevMsg()?.createdAt, msg().createdAt);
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
                      <View class={`${isUser() ? "items-end" : "items-start gap-2"} ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"}`}>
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
                          <AssistantReply text={text()} msgId={msg().id} at={msg().createdAt} drawnPages={taskDrawnPages()} />
                        </If>
                      </View>
                    );
                  }}
                </Each>
                </View>
              </If>

              <View
                onLayout={(e) => {
                  const composerResized = composerHeight() !== lastComposerHeight;
                  lastComposerHeight = composerHeight();
                  const moved = e.bounds.origin.y - lastSpacerTop;
                  lastSpacerTop = e.bounds.origin.y;
                  if (shouldFollowLayout({ pinned, held, settling, running: phaseTone(t().phase) === "running", composerResized, widthResized: false, moved })) {
                    endFollower.schedule();
                  }
                }}
                style={{ height: Math.max(0, composerHeight() - 8) }}
              />
            </TopBarScroll>

            <If when={!helper()}>
              <View
                onLayout={(e) => { const next = e.bounds.size.height; if (untracked(composerHeight) !== next) composerHeight.set(next); }}
                style={{ position: "absolute", bottom: 0, left: 0, right: 0, paddingBottom: dockFoot(), pointerEvents: "box-none" }}
                class="px-3 pt-1"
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
                <If when={taskQuestion()}>
                  {(session) => (
                    <Reveal open>
                      <View class="pb-2">
                        <QuestionPanel
                          session={session()}
                          typing={composer.text().trim().length > 0}
                          composerFocused={composer.editor.isFocused}
                          live={props.active !== false}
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
                  placeholder={
                    voice.active()
                      ? tr("convPane.placeholderListening")
                      : taskQuestion()?.reviseLabel()
                        ? tr("convPane.placeholderRevise")
                        : taskQuestion()
                          ? askedApproval()
                            ? tr("approval.placeholder")
                            : tr("convPane.placeholderQuestionOptions")
                          : tr("taskThread.placeholder")
                  }
                  voice={voice}
                  canSend={canSend()}
                  busy={thread().sending}
                  running={running()}
                  hideSend={taskQuestion() !== null}
                  stopLabel={tr("taskThread.stopLabel")}
                  onSend={() => void sendDraft()}
                  onStop={() => void stopTaskThreadRun(props.todoId)}
                  trailing={
                    <If when={taskQuestion()}>
                      {(session) => <QuestionActions session={session()} onAnswer={() => answerTaskQuestion(session())} />}
                    </If>
                  }
                  leading={
                    <NativeTooltip text={tr("taskThread.actionsLabel")} testID="tooltip-task-thread-menu">
                      <MenuButton
                        testID="task-thread-menu-btn"
                        above
                        accessibilityLabel={tr("taskThread.actionsLabel")}
                        items={() => taskMenuItems(t(), { inTaskTab: true })}
                        class="h-7 w-7 rounded-full items-center justify-center shrink-0"
                      >
                        <Icon name="plus-20" size={18} tone="fg" />
                      </MenuButton>
                    </NativeTooltip>
                  }
                />
              </View>
            </If>
          </>
        )}
      </If>
    </View>
  );
}
