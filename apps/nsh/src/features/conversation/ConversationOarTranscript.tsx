import { computed, type JSX, View, type ViewRef } from "nsh";
import type { CairnArtifact, CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { imageFileNameOf, LOCAL_IMAGE, readReply } from "../../lib/message-attachments";
import { oarEntryGroupState } from "../../lib/message-grouping";
import type { resolveTaskAccountState } from "../../lib/task-account";
import type { taskOriginConversation } from "../../lib/task-origin";
import { preparingLabel } from "../../lib/task-standing";
import type { groupOarRecords } from "../../lib/work-trace";
import {
  activeView,
  artifacts,
  currentConversationId,
  type currentOarSession,
  currentTodo,
  earlierError,
  earlierLoading,
  helperView,
  oarError,
  oarLoading,
  type outboxForWorker,
  type pendingInputs,
  retryOfflineMessage,
  sendQueuedOarInput,
  withdrawOfflineMessage,
  withdrawQueuedOarInput,
} from "../../store/app-store";
import { createSelectionHandlers } from "../../lib/transcript-pane";
import { InlineError } from "../../ui/feedback";
import { LoadingLine, SkeletonMessages } from "../../ui/loading";
import { NoticeCard } from "../../ui/notice-card";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { TimeDivider } from "../../ui/time-divider";
import { HelperTrace } from "./ConversationMenus";
import { OarRecordRow } from "./ConversationMessageParts";
import { MachineHandoffBanner } from "../shell/MachineHandoffBanner";
import { OfflineOutboxList } from "../shell/OfflineOutboxList";
import { TaskAppCards } from "../tasks/TaskApp";
import { TaskLimitNotice } from "../tasks/TaskLimitNotice";
import { QueuedOarInputsList, TaskBeforeLogSection, TaskBranchAndPending, TaskFirstRequestMeta } from "../tasks/TaskOriginLink";
import { extractChangedFiles, extractTurnOutputs } from "../../lib/turn-summary";
import { FilesChangedCard, TurnOutputsCard } from "./TurnSummaryCards";
import { anchorTaskArtifacts } from "../../lib/task-artifact-anchors";
import { PageCard } from "./MessageAttachments";
import { traceText } from "./WorkTrace";

type QueuedInputItem = NonNullable<NonNullable<ReturnType<typeof currentOarSession>>["queuedInputs"]>[number];

export interface OarTranscriptProps {
  todo: () => CairnTodo | null | undefined;
  groupedOar: () => ReturnType<typeof groupOarRecords>;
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
  onReload?: () => void;
  earlierLoading: () => boolean;
  earlierError: () => string | null;
  onRetryEarlier: () => void;
  selectionSource: string;
  onQuoteSelection: (text: string) => void;
  onSelectionRefresh?: () => void;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
  helperShown: () => boolean;
  helperNode?: JSX.Element;
  handoffNode?: JSX.Element;
  onSendQueued: (item: QueuedInputItem) => void;
  onWithdrawQueued: (clientMessageId: string) => void;
}

export function OarTranscript(props: OarTranscriptProps) {
  const anchoredArtifacts = computed(() =>
    anchorTaskArtifacts(props.groupedOar(), props.artifacts(), props.taskReplies()),
  );
  const firstUserIdx = computed(() => props.groupedOar().findIndex((entry) => entry.kind === "user"));
  const hasUser = computed(() => firstUserIdx() !== -1);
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
      <View
        selectable
        onSelectionChange={selectionHandlers.onSelectionChange}
        selectionMenu={selectionHandlers.selectionMenu}
        class={`gap-4 ${TEXT_SELECTION_CLASS}`}
      >
        <If when={!props.helperShown()}>
          <If when={props.earlierLoading()}>
            <View testID="earlier-records-loading" class="items-center py-1">
              <LoadingLine label={traceText().loadingEarlier} />
            </View>
          </If>
          <If when={!props.earlierLoading() && Boolean(props.earlierError())}>
            <InlineError
              testID="earlier-records-error"
              message={props.earlierError() ?? ""}
              onRetry={props.onRetryEarlier}
              compact
            />
          </If>
          <View class="gap-0">
            <Each of={props.groupedOar()} key={(item) => item.key}>
              {(item, idx) => {
                const nextAssistantText = computed(() => {
                  if (item().kind !== "work") return null;
                  const next = props.groupedOar()[idx() + 1];
                  return next?.kind === "assistant" ? next.text : null;
                });
                const nextInlineImgs = computed(() => {
                  const text = nextAssistantText();
                  if (!text) return undefined;
                  const names = new Set<string>();
                  for (const part of readReply(text).parts) {
                    if (part.kind === "image") {
                      names.add(
                        imageFileNameOf(
                          part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label,
                        ).toLowerCase(),
                      );
                    }
                  }
                  return names.size > 0 ? names : undefined;
                });
                const prevTokenUsage = computed(() => {
                  if (item().kind !== "assistant") return undefined;
                  const prev = props.groupedOar()[idx() - 1];
                  return prev?.kind === "work" ? prev.tokenUsage : undefined;
                });
                const prevChangedFiles = computed(() => {
                  if (item().kind !== "assistant" || item().streaming || item().state === "stopped") return [];
                  const prev = props.groupedOar()[idx() - 1];
                  return prev?.kind === "work" ? extractChangedFiles(prev.steps ?? []) : [];
                });
                const prevTurnOutputs = computed(() => {
                  if (item().kind !== "assistant" || item().streaming || item().state === "stopped") return [];
                  const prev = props.groupedOar()[idx() - 1];
                  return prev?.kind === "work" ? extractTurnOutputs(prev.steps ?? []) : [];
                });
                const group = computed(() =>
                  oarEntryGroupState(props.groupedOar(), idx(), props.taskOrigin() !== null, firstUserIdx()),
                );
                return (
                  <View
                    ref={(el) => {
                      if (item().kind === "assistant") props.onAssistantView?.(item().key, el ?? null);
                    }}
                    class={`w-full gap-2 ${idx() === 0 ? "" : group().groupedPrev ? "mt-1" : "mt-4"}`}
                  >
                    <If when={group().showDivider}>
                      <TimeDivider at={item().at} />
                    </If>
                    <OarRecordRow
                      item={item()}
                      dedupImageNames={nextInlineImgs()}
                      tokenUsage={prevTokenUsage()}
                      drawnPages={props.drawnPages?.()}
                      groupState={group()}
                      coordinatorOrigin={props.taskOrigin()}
                    />
                    <If when={prevChangedFiles().length > 0}>
                      <FilesChangedCard files={prevChangedFiles()} />
                    </If>
                    <If when={prevTurnOutputs().length > 0}>
                      <TurnOutputsCard outputs={prevTurnOutputs()} />
                    </If>
                    <TaskFirstRequestMeta show={() => group().isFirstUser} branch={props.checkoutBranch} />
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
          <TaskBranchAndPending
            branch={props.checkoutBranch}
            hasUser={hasUser}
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
            {props.handoffNode}
            <TaskLimitNotice todo={props.todo} state={props.taskAccount} />
          </View>
        </If>
        {props.helperNode}
      </View>
    </>
  );
}

interface ConversationOarTranscriptProps {
  isOarView: () => boolean;
  groupedOar: () => ReturnType<typeof groupOarRecords>;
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
}

export function ConversationOarTranscript(props: ConversationOarTranscriptProps) {
  const showBeforeLog = () =>
    Boolean(
      activeView().kind === "worker" &&
        currentTodo() &&
        ((!currentTodo()?.oarSessionId && !currentConversationId()) ||
          (props.isOarView() &&
            !helperView() &&
            !oarLoading() &&
            !oarError() &&
            props.groupedOar().length === 0 &&
            props.unechoedInputs().length === 0 &&
            Boolean(preparingLabel(currentTodo()?.execution?.preparing)))),
    );
  return (
    <>
      <If when={props.isOarView()}>
        <OarTranscript
          todo={currentTodo}
          groupedOar={props.groupedOar}
          taskOrigin={props.taskOrigin}
          checkoutBranch={props.checkoutBranch}
          unechoedInputs={props.unechoedInputs}
          queuedOarInputs={props.queuedOarInputs}
          offlineWorkerMessages={props.offlineWorkerMessages}
          artifacts={artifacts}
          taskReplies={props.taskReplies}
          drawnPages={props.drawnPages}
          taskAccount={props.taskAccount}
          taskRequest={props.taskRequest}
          recordsLoading={oarLoading}
          recordsError={oarError}
          earlierLoading={earlierLoading}
          earlierError={earlierError}
          onRetryEarlier={props.onRetryEarlier}
          selectionSource="main"
          onQuoteSelection={props.onQuoteSelection}
          onAssistantView={props.onAssistantView}
          helperShown={() => Boolean(helperView())}
          helperNode={<HelperTrace onAssistantView={props.onAssistantView} />}
          handoffNode={<MachineHandoffBanner />}
          onSendQueued={(q) => {
            const sid = currentTodo()?.oarSessionId;
            if (sid) void sendQueuedOarInput(sid, q);
          }}
          onWithdrawQueued={(id) => {
            const sid = currentTodo()?.oarSessionId;
            if (sid) void withdrawQueuedOarInput(sid, id);
          }}
        />
      </If>
      <TaskBeforeLogSection
        show={showBeforeLog}
        request={props.taskRequest}
        origin={props.taskOrigin}
        todo={currentTodo}
      />
    </>
  );
}
