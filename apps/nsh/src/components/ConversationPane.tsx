import { t } from "../i18n";
import {
  cleanup,
  Clipboard,
  computed,
  createMotion,
  Easing,
  effect,
  signal,
  untracked,
  View,
} from "nsh";
import type { CairnMessage } from "../api/types";
import { type FindBlock } from "../lib/conversation-find";
import {
  accountSwitchedHeadline,
  epochMs,
  extractAccountSwitchedNotice,
  extractMessageText,
  extractQuotaExhaustedNotice,
  isPureSystemNoise,
  phaseTone,
  quotaExhaustedHeadline,
} from "../lib/format";
import { animateLayout } from "../lib/animate-layout";
import { draftScopeForView } from "../lib/composer-drafts";
import { mentionsAsText } from "../lib/mentions";
import { newestLivePage, wordsSent } from "../lib/message-attachments";
import { browserSetupStop } from "../lib/own-browser-setup";
import { readableReply } from "../lib/reply-ui/readable";
import { secretCardOf } from "../lib/secret-card";
import { firstPendingQuestion, questionCardOf } from "../lib/pending-question";
import { takeoverCardOf } from "../lib/takeover-card";
import { startSuggestions } from "../lib/start-suggestions";
import { placeThreadReports, threadReportOf } from "../lib/thread-reports";
import { type ThreadLine, threadTranscript } from "../lib/thread-steps";
import { placeStartedTasks } from "../lib/started-tasks";
import { placeCoordinatorWork } from "../lib/coordinator-work";
import { isStoredCall, type TraceItem, visibleReply, type WorkStep } from "../lib/work-trace";
import {
  activeRun,
  activeTodos,
  activeView,
  appZoom,
  bootstrapData,
  chooseConversationModel,
  chooseThinkingLevel,
  connectionState,
  conversationContext,
  coordinatorDraft,
  coordinatorRecords,
  currentConversationId,
  currentModelMeta,
  currentProject,
  earlierMessagesLoading,
  followTaskSteps,
  hasEarlierMessages,
  isQueued,
  liveActivity,
  liveStreamText,
  liveStreamThinking,
  loadBackTo,
  loadCurrentMessages,
  loadEarlierMessages,
  MAIN_COMPOSER,
  messages,
  messagesError,
  messagesKept,
  messagesLoading,
  modelSwitchMarks,
  openingConversation,
  readConversation,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  sendingMessage,
  sendNow,
  settledQuestions,
  showToast,
  soughtMessage,
  stopActiveRun,
  submitMessage,
  viewKeyOf,
  withdrawQueued,
} from "../store/app-store";
import { EarlierButton } from "../ui/earlier-button";
import { createFollow } from "../ui/follow-latest";
import { LoadingLine, ShimmerText, SkeletonMessages } from "../ui/loading";
import { sidebarSlide } from "../ui/panel-slide";
import { ContextRing } from "../ui/context-ring";
import { Arriving } from "../ui/reveal";
import { NoticeCard } from "../ui/notice-card";
import { ReplyChips } from "../ui/reply-chips";
import { openTask } from "../ui/task-menu";
import { liveQuickReplies } from "../../../../packages/shared/src/records/quick-replies";
import { BrowserSetupCard } from "./BrowserSetupCard";
import { type ComposerDesk, createComposerDesk, focusComposer } from "./ComposerDesk";
import { ConnectionNotice } from "./ConnectionNotice";
import { ConversationFind, findBarRoom, showMessage } from "./ConversationFind";
import { ConversationTopBar } from "./ConversationMenus";
import {
  ConversationMessage,
  CoordinatorWork,
  livePageId,
  LiveReply,
  ModelSwitchDivider,
  QueuedMessages,
  replyFindBlocks,
  userFindBlock,
} from "./ConversationMessageParts";
import { ConversationView } from "./ConversationView";
import { ModelPickerControl } from "./ModelPickerControl";
import { createQuestionSession } from "./QuestionPanel";
import { AccountSwitchedDivider, QuotaExhaustedDivider } from "./QuotaRecapDivider";
import { createWaitingSecret, SecretJump } from "./WaitingSecret";
import { StartPage, startLift } from "./StartPage";
import { TaskGroup, ThreadReports } from "./TaskGroup";
import { traceText } from "./WorkTrace";

const isCard = (m: CairnMessage) =>
  Boolean(questionCardOf(m.content) || secretCardOf(m.content) || takeoverCardOf(m.content, m.id));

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

function ConversationModel(props: { desk: ComposerDesk }) {
  return (
    <>
      <ModelPickerControl
        open={props.desk.pickingModel()}
        onOpenChange={(open) => props.desk.pickingModel.set(open)}
        selectedProvider={selectedModelChoice()?.provider}
        selectedModelId={selectedModelChoice()?.modelId}
        selectedLabel={selectedModelLabel() || (selectedModelChoice() ? "" : t("composer.selectModel"))}
        unset={!selectedModelChoice()}
        selectedEffort={selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null}
        thinkingLevels={currentModelMeta()?.thinkingLevels}
        zoom={appZoom()}
        popoverTestID="model-picker-browser"
        triggerTestID="model-picker-trigger"
        shortcut={["⇧", "⌘", "M"]}
        onChooseModel={(m) => void chooseConversationModel(m.provider, m.modelId, m.label, m.thinkingDefault ?? null)}
        onChooseEffort={(level) => void chooseThinkingLevel(level)}
      />
      <If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} />}</If>
    </>
  );
}

export function ConversationPane() {
  const view = () => viewKeyOf(activeView());
  const isRunningNow = () => Boolean(activeRun()) || liveStreamText().length > 0 || liveStreamThinking();
  const follow = createFollow({
    page: view,
    rows: () => messages().length + coordinatorRecords().length + modelSwitchMarks().length,
    streaming: () => liveStreamText().length,
    running: isRunningNow,
  });
  const stageMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let shownView = "";
  effect(() => {
    const next = view();
    if (next === shownView) return;
    shownView = next;
    void stageMotion.play({
      duration: 180,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [0.35, 1], translateY: [5, 0] },
    });
  });
  effect(() => {
    if (settledQuestions().size > 0) follow.answered();
  });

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

  const headerTitle = () => {
    if (activeView().kind === "coordinator") return "Coordinator";
    return currentProject()?.name ?? t("convPane.projectFallback");
  };

  const coordinatorRunning = () => isRunningNow() || liveActivity().length > 0;
  const inOrder = () => messages().filter((m) => !isPureSystemNoise(m) && !isQueued(m));
  const coordinatorWork = computed(() =>
    placeCoordinatorWork(
      inOrder(),
      coordinatorRecords(),
      coordinatorRunning(),
    ),
  );
  const startedTasks = computed(() =>
    placeStartedTasks(inOrder(), bootstrapData()?.todos ?? [], coordinatorWork().folded),
  );
  const leadsOn = (id: string) => {
    const shown = shownRows();
    const next = shown[shown.findIndex((m) => m.id === id) + 1];
    if (next && isCard(next)) return true;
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
    followTaskSteps(runningTaskSessions());
  });
  cleanup(() => followTaskSteps([]));
  const coveredSince = () => coordinatorRecords()[0]?.at ?? Number.POSITIVE_INFINITY;
  const allMessages = () =>
    messages().filter(
      (m) =>
        !isPureSystemNoise(m) &&
        !startedTasks().calls.has(m.id) &&
        !coordinatorWork().folded.has(m.id) &&
        !(isStoredCall(m) && new Date(m.createdAt ?? 0).getTime() >= coveredSince()),
    );
  const settledMessages = () => allMessages().filter((m) => !isQueued(m));
  const visibleMessages = () => settledMessages().filter((m) => !threadReportOf(m));
  const reports = computed(() =>
    placeThreadReports(settledMessages(), (id) => coordinatorWork().before.has(id) || startedTasks().before.has(id)),
  );
  const shownRows = () => settledMessages().filter((m) => !reports().joined.has(m.id));
  const queuedMessages = () => allMessages().filter(isQueued);
  const chiefWorkState = (id: string, steps: WorkStep[]): TraceItem["state"] => {
    if (steps.some((s) => s.status === "stopped")) return "stopped";
    if (visibleMessages().at(-1)?.id === id && isRunningNow()) return "active";
    return undefined;
  };

  const findBlocks = (): FindBlock[] => {
    return visibleMessages().flatMap((m) => {
      if (m.role === "user") return [userFindBlock(m.id, extractMessageText(m.content))];
      const switched = extractAccountSwitchedNotice(m.content);
      if (switched) return replyFindBlocks(m.id, accountSwitchedHeadline(switched));
      const exhausted = extractQuotaExhaustedNotice(m.content);
      if (exhausted) return replyFindBlocks(m.id, quotaExhaustedHeadline(exhausted));
      return isCard(m) ? [] : replyFindBlocks(m.id, extractMessageText(visibleReply(m.content)));
    });
  };

  readLines = () =>
    visibleMessages().flatMap((m): ThreadLine[] => {
          if (m.role === "user") return [{ from: "owner", text: mentionsAsText(extractMessageText(m.content)) }];
          const switched = extractAccountSwitchedNotice(m.content);
          if (switched) return [{ from: "agent", text: accountSwitchedHeadline(switched) }];
          const exhausted = extractQuotaExhaustedNotice(m.content);
          if (exhausted) return [{ from: "agent", text: quotaExhaustedHeadline(exhausted) }];
          return isCard(m) ? [] : [{ from: "agent", text: readableReply(extractMessageText(visibleReply(m.content))) }];
        });

  effect(() => {
    livePageId.set(newestLivePage((readLines?.() ?? []).flatMap((line) => (line.from === "agent" ? [line.text] : []))));
  });
  const pendingCard = computed(() => firstPendingQuestion(messages(), settledQuestions()), {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const question = computed(() => {
    const card = pendingCard();
    return card ? createQuestionSession(card) : null;
  });
  const secret = createWaitingSecret(follow);
  const starting = () =>
    !openingConversation() && !messagesLoading() && (!messagesError() || messagesKept()) && allMessages().length === 0 && (connectionState() === "connected" || bootstrapData() !== null);
  const dockLift = () => (starting() ? startLift(follow.paneHeight(), follow.dockHeight()) : 0);

  const desk = createComposerDesk({
    prefix: "",
    files: MAIN_COMPOSER,
    draftScope: () => draftScopeForView(activeView()),
    running: isRunningNow,
    sending: sendingMessage,
    send: submitMessage,
    stop: stopActiveRun,
    said: computed(() => wordsSent(allMessages().filter((m) => m.role === "user").map((m) => extractMessageText(m.content)))),
    reply: () => {
      const last = visibleMessages().at(-1);
      const text = last?.role === "assistant" ? extractMessageText(visibleReply(last.content)).trim() : "";
      return last && text ? { id: last.id, text } : null;
    },
    writing: liveStreamText,
    question,
    keepBack: secret.keepBack,
    roomy: starting,
    onSend: () => {
      follow.pin();
      if (starting()) animateLayout("dock");
    },
  });
  effect(() => {
    const seed = coordinatorDraft();
    if (seed === null || activeView().kind !== "coordinator") return;
    untracked(() => {
      void desk.draftsReady().then(() => {
        if (untracked(coordinatorDraft) !== seed) return;
        coordinatorDraft.set(null);
        desk.draft([untracked(desk.text).trim(), seed].filter(Boolean).join("\n\n"));
      });
    });
  });

  const browserSetup = computed(() => {
    const stop = browserSetupStop(coordinatorRecords());
    const answered = stop && visibleMessages().some((m) => m.role === "user" && (epochMs(m.createdAt) ?? 0) > stop.at);
    return stop && !answered && !isRunningNow() ? stop.setup : null;
  });
  const thinkingAloud = () => liveStreamThinking() && !question();

  const sendingReply = signal(false);
  const suggestedReplies = computed(() => liveQuickReplies(messages(), { running: isRunningNow() }), {
    equals: (a, b) => a.join("\n") === b.join("\n"),
  });
  const sendSuggested = async (index: number) => {
    const text = suggestedReplies()[index];
    if (!text || sendingReply()) return;
    sendingReply.set(true);
    await submitMessage(text);
    sendingReply.set(false);
  };

  effect(() => {
    const sought = soughtMessage();
    if (!sought || readConversation() !== sought.threadId || currentConversationId() !== sought.threadId) return;
    untracked(() => {
      soughtMessage.set(null);
      follow.holdStill();
      void loadBackTo(sought.messageId).then((found) => {
        if (currentConversationId() !== sought.threadId) return;
        follow.holdStill();
        if (found) showMessage(sought.messageId, sought.query);
        else showToast(t("conversation.messageGone"));
      });
    });
  });

  return (
    <ConversationView
      testID="conversation-pane"
      scrollTestID="conversation-scroll"
      desk={desk}
      follow={follow}
      surface="background"
      class={`bg-background ${sidebarSlide.arriving() ? "" : "overflow-hidden"}`}
      placeholder={{ wide: t("convPane.placeholderDefault"), narrow: t("convPane.placeholderCompact") }}
      start={starting() ? { lift: dockLift() } : undefined}
      paddingTop={24 + findBarRoom()}
      scrollStyle={stageMotion.style}
      header={<ConversationTopBar title={headerTitle} onCopyConversation={copyConversation} />}
      modelPicker={<ConversationModel desk={desk} />}
      besideLatest={<SecretJump secret={secret} />}
      over={
        <>
          <ConnectionNotice />
          <ConversationFind conversation={view()} blocks={findBlocks} onClose={focusComposer} />
          <If when={starting()}>
            <StartPage
              projectName={activeView().kind === "project" ? (currentProject()?.name ?? t("convPane.thisProjectFallback")) : null}
              lift={dockLift()}
              dockHeight={follow.dockHeight()}
              suggestions={startSuggestions({
                todos: activeTodos(),
                projectId: activeView().kind === "project" ? (currentProject()?.id ?? null) : null,
                hasRepo: Boolean(currentProject()?.repoKind || currentProject()?.githubRepo || currentProject()?.localPath),
              })}
              onPick={(suggestion) => ("open" in suggestion ? openTask(suggestion.open) : desk.draft(suggestion.prompt))}
            />
          </If>
        </>
      }
    >
      <If when={connectionState() === "loading" && !bootstrapData()}>
        <LoadingLine testID="connecting" label={t("convPane.connecting")} />
      </If>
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
      <If when={hasEarlierMessages()}>
        <EarlierButton
          testID="load-earlier-messages"
          label={earlierMessagesLoading() ? t("conversation.loadingEarlier") : t("conversation.showEarlier")}
          disabled={earlierMessagesLoading()}
          onPress={() => void follow.keepPlace(loadEarlierMessages)}
        />
      </If>
      <Each of={switchMarksAfter(null)} key={(m) => m.id}>
        {(mark) => <ModelSwitchDivider mark={mark()} />}
      </Each>
      <Each of={shownRows()} key={(m) => m.id}>
        {(msg) => {
          const switchedNotice = () => extractAccountSwitchedNotice(msg().content);
          const exhaustedNotice = () => extractQuotaExhaustedNotice(msg().content);
          return (
            <View class="gap-4">
              <If when={coordinatorWork().before.get(msg().id)}>{(work) => <CoordinatorWork work={work()} />}</If>
              <If when={startedTasks().before.get(msg().id)}>{(tasks) => <TaskGroup tasks={tasks()} />}</If>
              <If when={switchedNotice()}>{(notice) => <AccountSwitchedDivider id={msg().id} notice={notice()} />}</If>
              <If when={exhaustedNotice()}>{(notice) => <QuotaExhaustedDivider id={msg().id} notice={notice()} />}</If>
              <If when={reports().at.get(msg().id)}>{(back) => <ThreadReports reports={back()} />}</If>
              <If when={!switchedNotice() && !exhaustedNotice() && !threadReportOf(msg())}>
                <ConversationMessage
                  message={msg()}
                  latest={visibleMessages().at(-1)?.id === msg().id}
                  workState={(steps) => chiefWorkState(msg().id, steps)}
                  leadsOn={leadsOn(msg().id)}
                  onSecretView={secret.onView}
                  onSwapModel={() => desk.pickingModel.set(true)}
                />
              </If>
              <Each of={switchMarksAfter(msg().id)} key={(m) => m.id}>
                {(mark) => <ModelSwitchDivider mark={mark()} />}
              </Each>
            </View>
          );
        }}
      </Each>
      <If when={coordinatorWork().trailing}>{(work) => <CoordinatorWork work={work()} />}</If>
      <If when={startedTasks().trailing.length > 0}>
        <TaskGroup tasks={startedTasks().trailing} />
      </If>
      <If when={((liveActivity() || thinkingAloud()) && coordinatorWork().trailing?.state !== "active") || liveStreamText().length > 0}>
        <View testID="assistant-streaming" class="w-full gap-1.5">
          <If when={coordinatorWork().trailing?.state !== "active" && (liveActivity() || (thinkingAloud() && !liveStreamText()))}>
            <Arriving>
              <ShimmerText class="text-read text-muted-foreground" style={{ numberOfLines: 2 }}>
                {liveActivity() || traceText().thinking}
              </ShimmerText>
            </Arriving>
          </If>
          <If when={liveStreamText().length > 0}>
            <LiveReply text={liveStreamText()} onTouch={follow.holdStill} />
          </If>
        </View>
      </If>
      <QueuedMessages
        messages={queuedMessages().map((message) => {
          const text = extractMessageText(message.content);
          return {
            id: message.id,
            text,
            sendNow: () => sendNow(message.id),
            withdraw: () => withdrawQueued(message.id),
          };
        })}
      />
      <If when={browserSetup()}>{(setup) => <BrowserSetupCard setup={setup()} onReply={submitMessage} />}</If>
      <If when={suggestedReplies().length > 0 && !question() && !browserSetup()}>
        <View class="-mt-2">
          <ReplyChips
            testID="quick-replies"
            itemID="quick-reply"
            label={t("convPane.suggestedReplies")}
            replies={suggestedReplies()}
            disabled={sendingReply() || sendingMessage()}
            keyed={!desk.canSend() && !desk.pickingModel()}
            onPick={(index) => void sendSuggested(index)}
          />
        </View>
      </If>
    </ConversationView>
  );
}
