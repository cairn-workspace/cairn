import { cleanup, computed, type JSX, Text, View, type ViewRef } from "nsh";
import { liveQuickReplies } from "../../../../../packages/shared/src/protocol/quick-replies";
import type { CairnArtifact, CairnTodo, OarStreamRecord } from "../../api/types";
import { t } from "../../i18n";
import { evalReadOnly } from "../../lib/eval-readonly";
import { codeCardOf, connectorCardOf, isCardMessage, projectCreateCardOf } from "../../lib/code-card";
import {
  extractAccountSwitchedNotice,
  extractAutomationTrigger,
  extractCompactionNotice,
  extractMessageText,
  extractQuotaExhaustedNotice,
  extractRunnerOfflineNotice,
  turnFailureOf,
} from "../../lib/format";
import { coalesceChiefAttachmentMessages, type ConversationSurfaceMode } from "./conversation-timeline";
export type { ConversationSurfaceMode };
import { imageFileNameOf, LOCAL_IMAGE, readReply } from "../../lib/message-attachments";
import { isGroupedUserPair, oarEntryGroupState, shouldShowChiefTimeDivider } from "../../lib/message-grouping";
import { questionCardOf, settledCard } from "../../lib/pending-question";
import type { placeReportedTasks } from "../../lib/reported-tasks";
import { secretCardOf } from "../../lib/secret-card";
import type { placeStartedTasks } from "../../lib/started-tasks";
import { takeoverCardOf } from "../../lib/takeover-card";
import type { resolveTaskAccountState } from "../../lib/task-account";
import { anchorTaskArtifacts } from "../../lib/task-artifact-anchors";
import type { taskOriginConversation } from "../../lib/task-origin";
import { preparingLabel, watchStanding, withLatinSpaces } from "../../lib/task-standing";
import { createSelectionHandlers } from "../../lib/transcript-pane";
import { extractChangedFiles, mergeChangedFilesWithPaths } from "../../lib/turn-summary";
import { type PlacedWork, interleaveCoordinatorWork, projectWorkTrace, type TraceItem, visibleReply, type WorkStep, hasCheckoutWorkStep, taskReceiptChangedFiles, type StepTokenUsage } from "../../lib/work-trace";
import {
  activeRun,
  activeView,
  artifacts,
  connectionState,
  currentConversationId,
  type currentOarSession,
  currentTodo,
  earlierError,
  earlierLoading,
  hasEarlierRecords,
  helperView,
  liveActivity,
  liveStreamText,
  loadCurrentMessages,
  messages,
  messagesError,
  messagesLoading,
  type modelSwitchMarks,
  oarError,
  oarLoading,
  oarRecords,
  type outboxForConversation,
  type outboxForWorker,
  type pendingInputs,
  quotedSnippet,
  retryOfflineMessage,
  sendingMessage,
  sendQueuedChiefMessage,
  sendQueuedOarInput,
  settledQuestions,
  submitMessage,
  withdrawOfflineMessage,
  withdrawQueuedChiefMessage,
  withdrawQueuedOarInput,
} from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { LoadingLine, ShimmerText, SkeletonMessages } from "../../ui/loading";
import { NoticeCard } from "../../ui/notice-card";
import { ReplyChips } from "../../ui/reply-chips";
import { Arriving } from "../../ui/reveal";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { TimeDivider } from "../../ui/time-divider";
import { CodeCard } from "../preview/CodeCard";
import { OwnBrowserSetupPanel } from "../preview/OwnBrowserSetupCard";
import { TakeoverCard } from "../preview/TakeoverCard";
import { CreateProjectCard } from "../projects/CreateProjectCard";
import { ConnectorCard } from "../settings/ConnectorCard";
import { SecretCard } from "../settings/SecretCard";
import { MachineHandoffBanner } from "../shell/MachineHandoffBanner";
import { OfflineOutboxList } from "../shell/OfflineOutboxList";
import { ReportedTaskGroup } from "../tasks/ReportedTaskGroup";
import { TaskAppCards } from "../tasks/TaskApp";
import { TaskGroup } from "../tasks/TaskGroup";
import { TaskLimitNotice } from "../tasks/TaskLimitNotice";
import { QueuedOarInputsList, TaskBeforeLogSection, TaskBranchAndPending, TaskFirstRequestMeta } from "../tasks/TaskOriginLink";
import { AutomationTriggerDivider } from "./AutomationTriggerDivider";
import { focusComposer, modelPickerOpen } from "./ConversationComposer";
import { HelperTrace } from "./ConversationMenus";
import { AssistantReply, CoordinatorWork, LiveReply, ModelSwitchDivider, OarRecordRow, RunnerOfflineNoticeCard, TurnFailureRow } from "./ConversationMessageParts";
import { HoldingWorkTrace } from "./HoldingUpdatesIndicator";
import { PageCard, UserBubble } from "./MessageAttachments";
import { QuestionInConversation, type QuestionSession } from "./QuestionPanel";
import { AccountSwitchedDivider, CompactionSummaryDivider, QuotaExhaustedDivider } from "./QuotaRecapDivider";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";

type QueuedInputItem = NonNullable<NonNullable<ReturnType<typeof currentOarSession>>["queuedInputs"]>[number];

export type ConversationSurfaceKind = "main" | "drawer";

export interface ConversationSurfaceBeforeLogProps {
  show: () => boolean;
  request: () => string;
  origin: () => ReturnType<typeof taskOriginConversation>;
  todo: () => CairnTodo | null | undefined;
}

export interface ConversationSurfaceProps {
  surface: ConversationSurfaceKind;
  mode: () => ConversationSurfaceMode;
  chief?: ConversationChiefTranscriptProps;
  worker?: OarTranscriptProps;
  beforeLog?: ConversationSurfaceBeforeLogProps;
  legacySlot?: JSX.Element;
}

export function ConversationSurface(props: ConversationSurfaceProps) {
  const worker = props.worker;
  const chief = props.chief;
  const beforeLog = props.beforeLog;
  return (
    <View testID={props.surface === "main" ? "conversation-surface-main" : "conversation-surface-drawer"} class="w-full gap-4">
      <If when={props.mode() === "worker" && Boolean(worker)}>
        <OarTranscript {...worker!} />
      </If>
      <If when={props.mode() === "chief" && Boolean(chief)}>
        <ConversationChiefTranscript {...chief!} />
      </If>
      {beforeLog ? (
        <TaskBeforeLogSection
          show={beforeLog.show}
          request={beforeLog.request}
          origin={beforeLog.origin}
          todo={beforeLog.todo}
        />
      ) : null}
      {props.legacySlot}
    </View>
  );
}

export interface MainConversationSurfaceProps {
  mode: () => ConversationSurfaceMode;
  groupedOar: () => TraceItem[];
  taskOrigin: () => ReturnType<typeof taskOriginConversation>;
  checkoutBranch: () => string | null;
  unechoedInputs: () => ReturnType<typeof pendingInputs>;
  queuedOarInputs: () => QueuedInputItem[];
  offlineWorkerMessages: () => ReturnType<typeof outboxForWorker>;
  taskReplies: () => string[];
  drawnPages?: () => ReadonlySet<string>;
  taskAccount: () => ReturnType<typeof resolveTaskAccountState>;
  taskRequest: () => string;
  onQuoteSelection: (text: string) => void;
  onRetryEarlier: () => void;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
  chief: ConversationChiefTranscriptProps;
}

export function MainConversationSurface(props: MainConversationSurfaceProps) {
  const showBeforeLog = () =>
    Boolean(
      activeView().kind === "worker" &&
        currentTodo() &&
        ((!currentTodo()?.oarSessionId && !currentConversationId()) ||
          (props.mode() === "worker" &&
            !helperView() &&
            !oarLoading() &&
            !oarError() &&
            props.groupedOar().length === 0 &&
            props.unechoedInputs().length === 0 &&
            Boolean(preparingLabel(currentTodo()?.execution?.preparing)))),
    );

  return (
    <ConversationSurface
      surface="main"
      mode={props.mode}
      chief={props.chief}
      worker={{
        todo: currentTodo,
        groupedOar: props.groupedOar,
        taskOrigin: props.taskOrigin,
        checkoutBranch: props.checkoutBranch,
        unechoedInputs: props.unechoedInputs,
        queuedOarInputs: props.queuedOarInputs,
        offlineWorkerMessages: props.offlineWorkerMessages,
        artifacts,
        taskReplies: props.taskReplies,
        drawnPages: props.drawnPages,
        taskAccount: props.taskAccount,
        taskRequest: props.taskRequest,
        recordsLoading: oarLoading,
        recordsError: oarError,
        rawRecords: oarRecords,
        hasEarlier: hasEarlierRecords,
        earlierLoading,
        earlierError,
        onRetryEarlier: props.onRetryEarlier,
        selectionSource: "main",
        onQuoteSelection: props.onQuoteSelection,
        onAssistantView: props.onAssistantView,
        helperShown: () => Boolean(helperView()),
        helperNode: () => <HelperTrace onAssistantView={props.onAssistantView} />,
        handoffNode: () => <MachineHandoffBanner />,
        onSendQueued: (q) => {
          const sid = currentTodo()?.oarSessionId;
          if (sid) void sendQueuedOarInput(sid, q);
        },
        onWithdrawQueued: (id) => {
          const sid = currentTodo()?.oarSessionId;
          if (sid) void withdrawQueuedOarInput(sid, id);
        },
      }}
      beforeLog={{
        show: showBeforeLog,
        request: props.taskRequest,
        origin: props.taskOrigin,
        todo: currentTodo,
      }}
    />
  );
}

export interface OarTranscriptProps {
  todo: () => CairnTodo | null | undefined;
  groupedOar: () => TraceItem[];
  taskOrigin: () => ReturnType<typeof taskOriginConversation>;
  checkoutBranch: () => string | null;
  unechoedInputs: () => ReturnType<typeof pendingInputs>;
  queuedOarInputs: () => QueuedInputItem[];
  offlineWorkerMessages: () => ReturnType<typeof outboxForWorker>;
  artifacts: () => CairnArtifact[];
  taskReplies: () => string[];
  drawnPages?: () => ReadonlySet<string>;
  taskAccount: () => ReturnType<typeof resolveTaskAccountState>;
  taskRequest: () => string;
  recordsLoading: () => boolean;
  recordsError: () => string | null;
  rawRecords?: () => readonly OarStreamRecord[];
  onReload?: () => void;
  hasEarlier?: () => boolean;
  earlierLoading: () => boolean;
  earlierError: () => string | null;
  onRetryEarlier: () => void;
  selectionSource: string;
  onQuoteSelection: (text: string) => void;
  onSelectionRefresh?: () => void;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
  helperShown: () => boolean;
  helperNode?: () => JSX.Element;
  handoffNode?: () => JSX.Element;
  onSendQueued: (item: QueuedInputItem) => void;
  onWithdrawQueued: (clientMessageId: string) => void;
}

function OarTranscript(props: OarTranscriptProps) {
  let mounted = false;
  const mountedTimer = setTimeout(() => {
    mounted = true;
  }, 120);
  cleanup(() => clearTimeout(mountedTimer));
  const anchoredArtifacts = computed(() =>
    anchorTaskArtifacts(props.groupedOar(), props.artifacts(), props.taskReplies(), {
      hasEarlier: Boolean(props.hasEarlier?.()),
      recordsLoading: props.recordsLoading(),
    }),
  );
  const firstUserIdx = computed(() => props.groupedOar().findIndex((entry) => entry.kind === "user"));
  const hasUser = computed(() => firstUserIdx() !== -1);
  const hasCheckoutInWork = computed(() => hasCheckoutWorkStep(props.groupedOar()));
  const activeWatchTodo = () => {
    const todo = props.todo();
    return todo?.waitingOn?.on === "watch" && todo.phase !== "done" && todo.phase !== "cancelled"
      ? todo
      : null;
  };
  const receiptFiles = computed(() => taskReceiptChangedFiles(props.rawRecords?.() ?? []));
  const rowMeta = computed(() => {
    const list = props.groupedOar();
    const hasOrigin = props.taskOrigin() !== null;
    const firstIdx = firstUserIdx();
    const receiptPaths = receiptFiles();
    const isSettledAssistantAt = (idx: number) => {
      const candidate = list[idx];
      const after = list[idx + 1];
      return Boolean(
        candidate &&
          candidate.kind === "assistant" &&
          !candidate.streaming &&
          candidate.state !== "stopped" &&
          after?.kind !== "error" &&
          after?.kind !== "account_switch",
      );
    };
    let lastSettledAssistantKey: string | null = null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (isSettledAssistantAt(i)) {
        lastSettledAssistantKey = list[i]!.key;
        break;
      }
    }
    const map = new Map<string, { idx: number; nextInlineImgs: ReadonlySet<string> | undefined; prevTokenUsage: StepTokenUsage | undefined; prevChangedFiles: ReturnType<typeof extractChangedFiles>; group: ReturnType<typeof oarEntryGroupState> }>();
    let turnWorkSteps: WorkStep[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]!;
      const next = list[i + 1];
      const prev = list[i - 1];
      if (entry.kind === "user") {
        turnWorkSteps = [];
      } else if (entry.kind === "work") {
        turnWorkSteps = [...turnWorkSteps, ...(entry.steps ?? [])];
      }
      let nextInlineImgs: ReadonlySet<string> | undefined;
      if (entry.kind === "work" && next?.kind === "assistant") {
        const names = new Set<string>();
        for (const part of readReply(next.text).parts) {
          if (part.kind === "image") names.add(imageFileNameOf(part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label).toLowerCase());
        }
        if (names.size > 0) nextInlineImgs = names;
      }
      const prevWork = prev?.kind === "work" ? prev : undefined;
      const settledAssistant = isSettledAssistantAt(i);
      let prevChangedFiles: ReturnType<typeof extractChangedFiles> = [];
      if (settledAssistant) {
        prevChangedFiles = extractChangedFiles(turnWorkSteps);
        if (entry.key === lastSettledAssistantKey && receiptPaths.length > 0) {
          prevChangedFiles = mergeChangedFilesWithPaths(prevChangedFiles, receiptPaths);
        }
        turnWorkSteps = [];
      }
      map.set(entry.key, {
        idx: i,
        nextInlineImgs,
        prevTokenUsage: entry.kind === "assistant" ? prevWork?.tokenUsage : undefined,
        prevChangedFiles,
        group: oarEntryGroupState(list, i, hasOrigin, firstIdx, props.hasEarlier?.() ?? false),
      });
    }
    return map;
  });
  const selectionHandlers = createSelectionHandlers(
    () => props.selectionSource,
    props.onQuoteSelection,
    props.onSelectionRefresh,
  );
  return (
    <>
      <If when={props.recordsLoading()}>
        <SkeletonMessages label={t("convPane.loadingOar")} />
      </If>
      <If when={props.recordsError()}>
        <NoticeCard
          tone="error"
          title={t("convPane.oarLoadFailed")}
          detail={props.recordsError() ?? undefined}
          action={
            props.onReload
              ? { testID: "task-thread-retry", label: t("taskThread.retry"), onPress: props.onReload }
              : undefined
          }
        />
      </If>
      <View class={`gap-4 ${TEXT_SELECTION_CLASS}`}>
        <If when={!props.helperShown()}>
          <If when={props.earlierLoading()}>
            <View testID="earlier-records-loading" class="items-center py-1">
              <LoadingLine label={traceText().loadingEarlier} />
            </View>
          </If>
          <View>
            <InlineErrorSlot
              testID="earlier-records-error"
              message={!props.earlierLoading() ? props.earlierError() : null}
              onRetry={props.onRetryEarlier}
              compact
              class="pb-4"
            />
            <View class="gap-0">
            <Each of={props.groupedOar()} key={(item) => item.key}>
              {(item, idx) => {
                const meta = () => rowMeta().get(item().key);
                const group = () =>
                  meta()?.group ??
                  oarEntryGroupState(props.groupedOar(), idx(), props.taskOrigin() !== null, firstUserIdx(), props.hasEarlier?.() ?? false);
                const prevChangedFiles = () => meta()?.prevChangedFiles ?? [];
                return (
                  <View
                    ref={(el) => {
                      if (item().kind === "assistant") props.onAssistantView?.(item().key, el ?? null);
                    }}
                    class={`w-full gap-2 ${(meta()?.idx ?? idx()) === 0 ? "" : group().groupedPrev ? "mt-1" : "mt-4"}`}
                  >
                    <If when={group().showDivider}>
                      <TimeDivider at={item().at} />
                    </If>
                    <OarRecordRow
                      item={item()}
                      dedupImageNames={meta()?.nextInlineImgs}
                      tokenUsage={meta()?.prevTokenUsage}
                      drawnPages={props.drawnPages?.()}
                      groupState={group()}
                      coordinatorOrigin={props.taskOrigin()}
                      selectionHandlers={selectionHandlers}
                      runtime={props.todo()?.execution?.runtime ?? props.taskAccount().vendor}
                      machineId={props.taskAccount().hostId}
                      changedFiles={prevChangedFiles()}
                      freshFiles={mounted}
                    />
                    <TaskFirstRequestMeta
                      show={() => group().isFirstUser && !hasCheckoutInWork() && !Boolean(props.hasEarlier?.())}
                      branch={props.checkoutBranch}
                    />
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
          </View>
          <TaskBranchAndPending
            branch={props.checkoutBranch}
            hasUser={() => props.recordsLoading() || hasUser() || hasCheckoutInWork() || Boolean(props.hasEarlier?.()) || props.groupedOar().length > 0}
            pending={props.unechoedInputs}
          />
          <QueuedOarInputsList
            items={props.queuedOarInputs}
            onSendNow={props.onSendQueued}
            onWithdraw={props.onWithdrawQueued}
          />
          <OfflineOutboxList
            items={props.offlineWorkerMessages}
            onRetry={(id) => void retryOfflineMessage(id)}
            onWithdraw={withdrawOfflineMessage}
          />
          <If when={anchoredArtifacts().unanchored.length > 0}>
            <View class="w-full gap-2 pr-6">
              <Each of={anchoredArtifacts().unanchored} key={(page) => page.key}>
                {(page) => <PageCard part={page()} drawn />}
              </Each>
            </View>
          </If>
          <If when={props.todo()?.app && !props.helperShown()}>
            <TaskAppCards todoIds={[props.todo()!.id]} />
          </If>
          <View class="w-full gap-1.5">
            {props.handoffNode?.()}
            <If when={activeWatchTodo()}>
              {(watching) => {
                const w = () => (watching().waitingOn?.on === "watch" ? watching().waitingOn?.watch : undefined);
                const iconName = () =>
                  w()?.kind === "pr"
                    ? "git-pull-request"
                    : w()?.kind === "webhook"
                      ? "webhook"
                      : w()?.kind === "script"
                        ? "terminal"
                        : "clock";
                const detail = () => (w()?.kind === "pr" ? t("standing.watchPrHint") : t("standing.watchActiveHint"));
                return (
                  <View
                    testID="task-watch-notice"
                    class="w-full flex-row items-center gap-2 rounded-[10px] border border-foreground/[0.08] bg-foreground/[0.04] px-3 py-1.5"
                  >
                    <Icon name={iconName()} size={15} tone="muted" />
                    <Text
                      testID="task-watch-notice-title"
                      class="min-w-0 shrink text-[13px] text-foreground"
                      style={{ numberOfLines: 1 }}
                    >
                      {withLatinSpaces(watchStanding(watching()))}
                    </Text>
                    <Text
                      testID="task-watch-notice-detail"
                      class="min-w-0 flex-1 text-right text-[12px] text-muted-foreground"
                      style={{ numberOfLines: 1 }}
                    >
                      {detail()}
                    </Text>
                  </View>
                );
              }}
            </If>
            <TaskLimitNotice todo={props.todo} state={props.taskAccount} />
          </View>
        </If>
        {props.helperNode?.()}
      </View>
    </>
  );
}

export interface ConversationChiefTranscriptProps {
  switchMarksAfter: (visibleId: string | null) => ReturnType<typeof modelSwitchMarks>;
  visibleMessages: () => ReturnType<typeof messages>;
  allMessages?: () => ReturnType<typeof messages>;
  queuedChiefIds: () => Set<string>;
  coordinatorWorkBefore: () => Map<string, PlacedWork>;
  coordinatorWorkTrailing: () => PlacedWork | undefined;
  startedTasks: () => ReturnType<typeof placeStartedTasks>;
  reportedTasks: () => ReturnType<typeof placeReportedTasks>;
  appsAfter: () => (id: string) => string[];
  leadsOn: (id: string) => boolean;
  awaitedReply: () => string | null;
  chiefWorkState: (id: string, steps: WorkStep[]) => TraceItem["state"];
  asked: () => { session: QuestionSession; quick: boolean } | null;
  question: () => QuestionSession | null;
  draft: () => string;
  onSecretView: (requestId: string, view: ViewRef | null) => void;
  onMessageView?: (messageId: string, view: ViewRef | null) => void;
  highlightedMessageId?: () => string | null;
  offlineConversationMessages: () => ReturnType<typeof outboxForConversation>;
  thinkingAloud: () => boolean;
  holdStill: () => void;
  suggestedReplies: () => ReturnType<typeof liveQuickReplies>;
  sendingReply: () => boolean;
  onPickSuggested: (index: number) => void;
}

function ConversationChiefTranscript(props: ConversationChiefTranscriptProps) {
  const selectionHandlers = createSelectionHandlers(
    () => "main",
    (text) => {
      quotedSnippet.set({ msgId: "menu", text });
      focusComposer();
    },
  );
  const blockedIds = computed(() => {
    const queued = props.queuedChiefIds();
    const out = new Set<string>();
    for (const m of props.visibleMessages()) {
      if (
        queued.has(m.id) ||
        extractRunnerOfflineNotice(m.content) ||
        extractAccountSwitchedNotice(m.content) ||
        extractQuotaExhaustedNotice(m.content) ||
        extractCompactionNotice(m.content) ||
        turnFailureOf(m.content)
      ) {
        out.add(m.id);
      }
    }
    return out;
  });
  const replying = () => Boolean(activeRun() && (activeRun() as { phase?: string }).phase !== "holding_updates");
  const newestFailureId = computed(
    () => props.visibleMessages().findLast((m) => turnFailureOf(m.content))?.id ?? null,
  );
  const coalescedMessages = computed(() => {
    const list = props.visibleMessages();
    const blocked = blockedIds();
    return coalesceChiefAttachmentMessages(list, {
      hasWorkTrace: (msg) => msg.role !== "user" && projectWorkTrace({ kind: "message", msg }).steps.length > 0,
      isCardOrNotice: (msg) =>
        blocked.has(msg.id) ||
        Boolean(questionCardOf(msg.content)) ||
        Boolean(secretCardOf(msg.content)) ||
        Boolean(takeoverCardOf(msg.content, msg.id)) ||
        Boolean(codeCardOf(msg.content)) ||
        Boolean(connectorCardOf(msg.content)) ||
        Boolean(projectCreateCardOf(msg.content)) ||
        isCardMessage(msg.content),
      hasBoundaryBefore: (id) =>
        props.coordinatorWorkBefore().has(id) ||
        props.startedTasks().before.has(id) ||
        props.reportedTasks().standaloneBefore.has(id),
      hasBoundaryAfter: (id) =>
        props.switchMarksAfter(id).length > 0 || props.appsAfter()(id).length > 0,
    });
  });
  const messageById = computed(() => {
    const map = new Map<string, ReturnType<typeof messages>[number]>();
    for (const m of props.allMessages?.() ?? props.visibleMessages()) {
      map.set(m.id, m);
    }
    return map;
  });
  const timelineRows = computed(() =>
    interleaveCoordinatorWork(
      coalescedMessages(),
      props.coordinatorWorkBefore(),
      props.coordinatorWorkTrailing(),
      { idOf: (entry) => entry.anchorFirst.id, keyOf: (entry) => `entry:${entry.key}` },
    ),
  );
  const renderEmbeddedCard = (cardMsgId: string): JSX.Element | null => {
    const m = messageById().get(cardMsgId);
    if (!m) return null;
    const raw = questionCardOf(m.content);
    const card = raw && settledCard(raw, settledQuestions().get(raw.requestId));
    if (!card) return null;
    return (
      <QuestionInConversation
        card={card}
        session={props.asked()?.session.card.requestId === card.requestId ? (props.asked()?.session ?? null) : null}
        typing={props.draft().trim().length > 0}
      />
    );
  };
  return (
    <>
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
  
      <View class={`gap-4 ${TEXT_SELECTION_CLASS}`}>
        <Each of={props.switchMarksAfter(null)} key={(m) => m.id}>
          {(mark) => <ModelSwitchDivider mark={mark()} />}
        </Each>
        <View class="gap-0">
        <Each of={timelineRows()} key={(row) => row.key}>
          {(row, rowIdx) => {
            const isWork = () => row().kind === "work";
            const workRow = () =>
              row().kind === "work"
                ? (row() as { kind: "work"; key: string; work: PlacedWork; beforeMessageId?: string; beforeMsgIdx?: number })
                : null;
            const workShowDivider = () => {
              const wr = workRow();
              if (!wr || wr.beforeMsgIdx === undefined) return false;
              const target = coalescedMessages()[wr.beforeMsgIdx]?.anchorFirst;
              const prev = coalescedMessages()[wr.beforeMsgIdx - 1]?.anchorLast;
              if (!target) return false;
              return shouldShowChiefTimeDivider(
                prev ? { role: prev.role, at: prev.createdAt } : null,
                { role: target.role, at: target.createdAt },
              );
            };
            type Entry = ReturnType<typeof coalescedMessages>[number];
            const entry = () =>
              row().kind === "message"
                ? (row() as { kind: "message"; key: string; msg: Entry; msgIdx: number }).msg
                : null;
            const msgIdx = () =>
              row().kind === "message"
                ? (row() as { kind: "message"; key: string; msg: Entry; msgIdx: number }).msgIdx
                : -1;
            const msg = () => entry()?.anchorFirst ?? null;
            const tailMsg = () => entry()?.anchorLast ?? null;
            const isUser = () => msg()?.role === "user";
            const text = () => entry()?.text ?? "";
            const workTrace = computed(() => {
              const m = msg();
              return m ? projectWorkTrace({ kind: "message", msg: m }) : { steps: [] as WorkStep[], durationMs: undefined };
            });
            const qBlock = computed(() => {
              const m = msg();
              if (!m) return null;
              const card = questionCardOf(m.content);
              return card && settledCard(card, settledQuestions().get(card.requestId));
            });
            const takeoverCard = computed(() => {
              const m = msg();
              return m && !isUser() ? takeoverCardOf(m.content, m.id) : null;
            });
            const offlineNotice = computed(() => {
              const m = msg();
              return m ? extractRunnerOfflineNotice(m.content) : null;
            });
            const switchedNotice = computed(() => {
              const m = msg();
              return m ? extractAccountSwitchedNotice(m.content) : null;
            });
            const exhaustedNotice = computed(() => {
              const m = msg();
              return m ? extractQuotaExhaustedNotice(m.content) : null;
            });
            const compactionNotice = computed(() => {
              const m = msg();
              return m ? extractCompactionNotice(m.content) : null;
            });
            const automationTrigger = computed(() => {
              const m = msg();
              return m && isUser() ? extractAutomationTrigger(m.content) : null;
            });
            const prevEntry = () => {
              const i = msgIdx();
              return i >= 0 ? coalescedMessages()[i - 1] : undefined;
            };
            const nextEntry = () => {
              const i = msgIdx();
              return i >= 0 ? coalescedMessages()[i + 1] : undefined;
            };
            const prevMsg = () => prevEntry()?.anchorLast;
            const nextMsg = () => nextEntry()?.anchorFirst;
            const isHighlighted = () => {
              const e = entry();
              const hi = props.highlightedMessageId?.();
              return Boolean(e && hi && e.memberIds.includes(hi));
            };
            const hasBeforeDivider = () => {
              const m = msg();
              if (!m) return false;
              const prev = prevMsg();
              return Boolean(
                props.coordinatorWorkBefore().has(m.id) ||
                  props.startedTasks().before.has(m.id) ||
                  props.reportedTasks().standaloneBefore.has(m.id) ||
                  (prev && props.switchMarksAfter(prev.id).length > 0),
              );
            };
            const hasAfterDivider = () => {
              const tail = tailMsg();
              if (!tail) return false;
              const next = nextMsg();
              return Boolean(
                props.switchMarksAfter(tail.id).length > 0 ||
                  (next &&
                    (props.coordinatorWorkBefore().has(next.id) ||
                      props.startedTasks().before.has(next.id) ||
                      props.reportedTasks().standaloneBefore.has(next.id))),
              );
            };
            const showDivider = () => {
              const m = msg();
              if (!m || props.coordinatorWorkBefore().has(m.id)) return false;
              const prev = prevMsg();
              return shouldShowChiefTimeDivider(
                prev ? { role: prev.role, at: prev.createdAt } : null,
                { role: m.role, at: m.createdAt },
              );
            };
            const groupedPrev = () => {
              const m = msg();
              const prev = prevMsg();
              if (!m || !prev) return false;
              const blocked = blockedIds();
              return isGroupedUserPair(
                { role: prev.role, at: prev.createdAt },
                { role: m.role, at: m.createdAt },
                {
                  prevBlocked: blocked.has(prev.id),
                  currBlocked: blocked.has(m.id),
                  hasIntervening: hasBeforeDivider(),
                },
              );
            };
            const groupedNext = () => {
              const tail = tailMsg();
              const next = nextMsg();
              if (!tail || !next) return false;
              const blocked = blockedIds();
              return isGroupedUserPair(
                { role: tail.role, at: tail.createdAt },
                { role: next.role, at: next.createdAt },
                {
                  prevBlocked: blocked.has(tail.id),
                  currBlocked: blocked.has(next.id),
                  hasIntervening: hasAfterDivider(),
                },
              );
            };
            return (
              <View
                testID={!isWork() && isHighlighted() ? `jumped-message-${props.highlightedMessageId?.()}` : undefined}
                ref={(view) => {
                  const e = entry();
                  if (e) for (const id of e.memberIds) props.onMessageView?.(id, view ?? null);
                }}
                class={`gap-4 ${rowIdx() === 0 ? "" : !isWork() && groupedPrev() ? "mt-1" : "mt-4"} ${!isWork() && isHighlighted() ? "-mx-2 rounded-[12px] bg-accent/10 px-2 py-1.5" : ""}`}
              >
                <If when={workRow()}>
                  {(wr) => (
                    <>
                      <If when={workShowDivider() && wr().beforeMsgIdx !== undefined}>
                        <TimeDivider at={coalescedMessages()[wr().beforeMsgIdx!]!.anchorFirst.createdAt} />
                      </If>
                      <CoordinatorWork work={wr().work} renderCard={renderEmbeddedCard} />
                    </>
                  )}
                </If>
                <If when={entry()}>
                  {(e) => {
                    const m = () => e().anchorFirst;
                    const tail = () => e().anchorLast;
                    return (
                      <>
                        <If when={showDivider()}>
                          <TimeDivider at={m().createdAt} />
                        </If>
                        <If when={props.startedTasks().before.get(m().id)}>
                          {(tasks) => <TaskGroup tasks={tasks()} />}
                        </If>
                        <If when={props.reportedTasks().standaloneBefore.get(m().id)}>
                          {(reports) => (
                            <View class={props.startedTasks().before.has(m().id) ? "pt-4" : ""}>
                              <ReportedTaskGroup reports={reports()} />
                            </View>
                          )}
                        </If>
                        <If when={switchedNotice()}>
                          {(notice) => <AccountSwitchedDivider id={m().id} notice={notice()} />}
                        </If>
                        <If when={exhaustedNotice()}>
                          {(notice) => <QuotaExhaustedDivider id={m().id} notice={notice()} />}
                        </If>
                        <If when={compactionNotice()}>
                          {(notice) => <CompactionSummaryDivider id={m().id} notice={notice()} />}
                        </If>
                        <If when={automationTrigger()}>
                          {(trigger) => <AutomationTriggerDivider id={m().id} trigger={trigger()} />}
                        </If>
                        <If when={!switchedNotice() && !exhaustedNotice() && !compactionNotice() && !automationTrigger()}>
                          <View class={isUser() ? "items-end" : "items-start gap-2"}>
                          <TurnFailureRow
                            message={m()}
                            latest={newestFailureId() === m().id}
                            busy={replying()}
                            onSwapModel={() => modelPickerOpen.set(true)}
                          />
                          <If when={offlineNotice()}>
                            {(notice) => <RunnerOfflineNoticeCard notice={notice()} />}
                          </If>
                          <If when={isUser()}>
                            <UserBubble
                              text={text()}
                              at={m().createdAt}
                              findKey={m().id}
                              groupedPrev={groupedPrev()}
                              groupedNext={groupedNext()}
                              hideFooter={groupedNext()}
                              queued={props.queuedChiefIds().has(m().id)}
                              queuedId={m().id}
                              onSendNow={() => void sendQueuedChiefMessage(m().id)}
                              onWithdraw={() => void withdrawQueuedChiefMessage(m().id)}
                            />
                          </If>
                          <If when={!isUser() && workTrace().steps.length > 0}>
                            <WorkTraceDisclosure
                              testID="chief-work-group"
                              steps={workTrace().steps}
                              state={props.chiefWorkState(m().id, workTrace().steps)}
                              durationMs={workTrace().durationMs}
                            />
                          </If>
                          <If when={qBlock()}>
                            {(card) => (
                              <QuestionInConversation
                                card={card()}
                                session={props.asked()?.session.card.requestId === card().requestId ? (props.asked()?.session ?? null) : null}
                                typing={props.draft().trim().length > 0}
                              />
                            )}
                          </If>
                          <If when={isUser() ? null : secretCardOf(m().content)}>
                            {(card) => (
                              <SecretCard
                                card={card()}
                                onView={(view) => props.onSecretView(card().requestId, view ?? null)}
                              />
                            )}
                          </If>
                          <If when={takeoverCard()}>{(card) => <TakeoverCard card={card()} />}</If>
                          <If when={isUser() ? null : codeCardOf(m().content)}>{(card) => <CodeCard card={card()} />}</If>
                          <If when={isUser() ? null : connectorCardOf(m().content)}>{(card) => <ConnectorCard card={card()} />}</If>
                          <If when={isUser() ? null : projectCreateCardOf(m().content)}>{(card) => <CreateProjectCard card={card()} />}</If>
                          <If when={!isUser() && !isCardMessage(m().content) && !takeoverCard() && text().length > 0}>
                            <View
                              selectable={!e().pureAttachments}
                              onSelectionChange={e().pureAttachments ? undefined : selectionHandlers.onSelectionChange}
                              selectionMenu={e().pureAttachments ? undefined : selectionHandlers.selectionMenu}
                              class="w-full"
                            >
                              <AssistantReply
                                text={text()}
                                msgId={m().id}
                                at={m().createdAt}
                                leadsOn={props.leadsOn(tail().id)}
                                awaited={e().memberIds.includes(props.awaitedReply() ?? "") && !props.question()}
                                interrupted={props.chiefWorkState(tail().id, workTrace().steps) === "stopped"}
                                tokenUsage={tail().tokenUsage ?? undefined}
                                reports={props.reportedTasks().forReply.get(tail().id)}
                              />
                            </View>
                          </If>
                          </View>
                        </If>
                        <TaskAppCards todoIds={props.appsAfter()(tail().id)} />
                        <Each of={props.switchMarksAfter(tail().id)} key={(mark) => mark.id}>
                          {(mark) => <ModelSwitchDivider mark={mark()} />}
                        </Each>
                      </>
                    );
                  }}
                </If>
              </View>
            );
          }}
        </Each>
        </View>

        <If when={props.suggestedReplies().length > 0 && !props.question()}>
          <ReplyChips
            testID="quick-replies"
            itemID="quick-reply"
            label={t("convPane.suggestedReplies")}
            replies={props.suggestedReplies()}
            disabled={evalReadOnly() || props.sendingReply() || sendingMessage()}
            keyed={!evalReadOnly() && props.draft().trim().length === 0 && !modelPickerOpen()}
            onPick={props.onPickSuggested}
          />
        </If>
        <OfflineOutboxList items={props.offlineConversationMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
        <If when={props.startedTasks().trailing.length > 0}>
          <TaskGroup tasks={props.startedTasks().trailing} />
        </If>
        <If when={props.reportedTasks().trailing.length > 0}>
          <View class={props.startedTasks().trailing.length > 0 ? "pt-4" : ""}>
            <ReportedTaskGroup reports={props.reportedTasks().trailing} />
          </View>
        </If>
        <If
          when={
            ((liveActivity() || props.thinkingAloud()) && props.coordinatorWorkTrailing()?.state !== "active") ||
            liveStreamText().length > 0
          }
        >
          <View testID="assistant-streaming" class="w-full gap-1.5">
            <If when={props.coordinatorWorkTrailing()?.state !== "active" && !liveStreamText() && (liveActivity() || props.thinkingAloud())}>
              <Arriving>
                <ShimmerText class="text-[14px] text-muted-foreground" style={{ numberOfLines: 2 }}>
                  {liveActivity() || traceText().thinking}
                </ShimmerText>
              </Arriving>
            </If>
            <If when={liveStreamText().length > 0}>
              <View
                selectable
                onSelectionChange={selectionHandlers.onSelectionChange}
                selectionMenu={selectionHandlers.selectionMenu}
                class="w-full"
              >
                <LiveReply text={liveStreamText()} onTouch={props.holdStill} reserveActions />
              </View>
            </If>
          </View>
        </If>
        <OwnBrowserSetupPanel messages={messages()} onSend={(text) => void submitMessage(text, undefined, undefined, { includeComposerAttachments: false })} />
        <HoldingWorkTrace />
      </View>
    </>
  );
}
