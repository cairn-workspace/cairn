import { computed, type JSX, View, type ViewRef } from "nsh";
import type { CairnArtifact, CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { imageFileNameOf, LOCAL_IMAGE, readReply } from "../../lib/message-attachments";
import { oarEntryGroupState } from "../../lib/message-grouping";
import type { resolveTaskAccountState } from "../../lib/task-account";
import type { taskOriginConversation } from "../../lib/task-origin";
import { hasCheckoutWorkStep, type StepTokenUsage, type TraceItem } from "../../lib/work-trace";
import {
  type currentOarSession,
  type outboxForWorker,
  type pendingInputs,
  retryOfflineMessage,
  withdrawOfflineMessage,
} from "../../store/app-store";
import { createSelectionHandlers } from "../../lib/transcript-pane";
import { InlineErrorSlot } from "../../ui/feedback";
import { LoadingLine, SkeletonMessages } from "../../ui/loading";
import { NoticeCard } from "../../ui/notice-card";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { TimeDivider } from "../../ui/time-divider";
import { OarRecordRow } from "./ConversationMessageParts";
import { OfflineOutboxList } from "../shell/OfflineOutboxList";
import { TaskAppCards } from "../tasks/TaskApp";
import { TaskLimitNotice } from "../tasks/TaskLimitNotice";
import { QueuedOarInputsList, TaskBranchAndPending, TaskFirstRequestMeta } from "../tasks/TaskOriginLink";
import { extractChangedFiles, extractTurnOutputs } from "../../lib/turn-summary";
import { FilesChangedCard, TurnOutputsCard } from "./TurnSummaryCards";
import { anchorTaskArtifacts } from "../../lib/task-artifact-anchors";
import { PageCard } from "./MessageAttachments";
import { traceText } from "./WorkTrace";

type QueuedInputItem = NonNullable<NonNullable<ReturnType<typeof currentOarSession>>["queuedInputs"]>[number];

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

export function OarTranscript(props: OarTranscriptProps) {
  const anchoredArtifacts = computed(() =>
    anchorTaskArtifacts(props.groupedOar(), props.artifacts(), props.taskReplies()),
  );
  const firstUserIdx = computed(() => props.groupedOar().findIndex((entry) => entry.kind === "user"));
  const hasUser = computed(() => firstUserIdx() !== -1);
  const hasCheckoutInWork = computed(() => hasCheckoutWorkStep(props.groupedOar()));
  const rowMeta = computed(() => {
    const list = props.groupedOar();
    const hasOrigin = props.taskOrigin() !== null;
    const firstIdx = firstUserIdx();
    const map = new Map<
      string,
      {
        idx: number;
        nextInlineImgs: ReadonlySet<string> | undefined;
        prevTokenUsage: StepTokenUsage | undefined;
        prevChangedFiles: ReturnType<typeof extractChangedFiles>;
        prevTurnOutputs: ReturnType<typeof extractTurnOutputs>;
        group: ReturnType<typeof oarEntryGroupState>;
      }
    >();
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i]!;
      const next = list[i + 1];
      const prev = list[i - 1];
      let nextInlineImgs: ReadonlySet<string> | undefined;
      if (entry.kind === "work" && next?.kind === "assistant") {
        const names = new Set<string>();
        for (const part of readReply(next.text).parts) {
          if (part.kind === "image") {
            names.add(
              imageFileNameOf(
                part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label,
              ).toLowerCase(),
            );
          }
        }
        if (names.size > 0) nextInlineImgs = names;
      }
      const prevWork = prev?.kind === "work" ? prev : undefined;
      const settledAssistant = entry.kind === "assistant" && !entry.streaming && entry.state !== "stopped";
      map.set(entry.key, {
        idx: i,
        nextInlineImgs,
        prevTokenUsage: entry.kind === "assistant" ? prevWork?.tokenUsage : undefined,
        prevChangedFiles: settledAssistant && prevWork ? extractChangedFiles(prevWork.steps ?? []) : [],
        prevTurnOutputs: settledAssistant && prevWork ? extractTurnOutputs(prevWork.steps ?? []) : [],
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
                const prevTurnOutputs = () => meta()?.prevTurnOutputs ?? [];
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
                    />
                    <If when={prevChangedFiles().length > 0}>
                      <FilesChangedCard files={prevChangedFiles()} />
                    </If>
                    <If when={prevTurnOutputs().length > 0}>
                      <TurnOutputsCard outputs={prevTurnOutputs()} />
                    </If>
                    <TaskFirstRequestMeta
                      show={() => group().isFirstUser && !hasCheckoutInWork()}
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
            hasUser={() => hasUser() || hasCheckoutInWork()}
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
            <TaskLimitNotice todo={props.todo} state={props.taskAccount} />
          </View>
        </If>
        {props.helperNode?.()}
      </View>
    </>
  );
}

