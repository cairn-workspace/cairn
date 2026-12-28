import { computed, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { imageFileNameOf, LOCAL_IMAGE, readReply } from "../lib/message-attachments";
import { oarEntryGroupState } from "../lib/message-grouping";
import type { resolveTaskAccountState } from "../lib/task-account";
import type { taskOriginConversation } from "../lib/task-origin";
import { preparingLabel } from "../lib/task-standing";
import type { groupOarRecords } from "../lib/work-trace";
import {
  activeView,
  artifacts,
  currentConversationId,
  type currentOarSession,
  currentTodo,
  earlierLoading,
  hasEarlierRecords,
  helperView,
  oarError,
  oarLoading,
  oarReconnecting,
  type outboxForWorker,
  type pendingInputs,
  retryOfflineMessage,
  selectionQuote,
  sendQueuedOarInput,
  withdrawOfflineMessage,
  withdrawQueuedOarInput,
} from "../store/app-store";
import { SkeletonMessages } from "../ui/loading";
import { NoticeCard } from "../ui/notice-card";
import { TEXT_SELECTION_CLASS } from "../ui/surface-tokens";
import { TimeDivider } from "../ui/time-divider";
import { HelperTrace } from "./ConversationMenus";
import { OarRecordRow } from "./ConversationMessageParts";
import { MachineHandoffBanner } from "./MachineHandoffBanner";
import { OfflineOutboxList } from "./OfflineOutboxList";
import { TaskAppCards } from "./TaskApp";
import { TaskLimitNotice } from "./TaskLimitNotice";
import { QueuedOarInputsList, TaskBeforeLogSection, TaskBranchAndPending, TaskFirstRequestMeta } from "./TaskOriginLink";
import { anchorTaskArtifacts } from "../lib/task-artifact-anchors";
import { PageCard } from "./MessageAttachments";
import { TraceReconnecting, traceText } from "./WorkTrace";

interface ConversationOarTranscriptProps {
  isOarView: () => boolean;
  groupedOar: () => ReturnType<typeof groupOarRecords>;
  taskOrigin: () => ReturnType<typeof taskOriginConversation>;
  checkoutBranch: () => string | null;
  unechoedInputs: () => ReturnType<typeof pendingInputs>;
  queuedOarInputs: () => NonNullable<NonNullable<ReturnType<typeof currentOarSession>>["queuedInputs"]>;
  offlineWorkerMessages: () => ReturnType<typeof outboxForWorker>;
  taskReplies: () => string[];
  taskAccount: () => ReturnType<typeof resolveTaskAccountState>;
  taskRequest: () => string;
  onLoadEarlier: () => void;
}

export function ConversationOarTranscript(props: ConversationOarTranscriptProps) {
  const anchoredArtifacts = computed(() => anchorTaskArtifacts(props.groupedOar(), artifacts(), props.taskReplies()));
  return (
    <>
    <If when={props.isOarView()}>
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
              onPress={props.onLoadEarlier}
              class="self-center rounded-full px-3 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <Text class="text-[13px] text-muted-foreground">
                {earlierLoading() ? traceText().loadingEarlier : traceText().loadEarlier}
              </Text>
            </Button>
          </If>
          <View class="gap-0">
          <Each of={props.groupedOar()} key={(item) => item.key}>
            {(item, idx) => {
              const nextInlineImgs = () => {
                if (item().kind !== "work") return undefined;
                const list = props.groupedOar();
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
                const list = props.groupedOar();
                const prev = list[idx() - 1];
                return prev?.kind === "work" ? prev.tokenUsage : undefined;
              };
              const group = computed(() => oarEntryGroupState(props.groupedOar(), idx(), props.taskOrigin() !== null));
              return (
                <View class={`w-full gap-2 ${idx() === 0 ? "" : group().groupedPrev ? "mt-1" : "mt-4"}`}>
                  <If when={group().showDivider}>
                    <TimeDivider at={item().at} />
                  </If>
                  <OarRecordRow
                    item={item()}
                    dedupImageNames={nextInlineImgs()}
                    tokenUsage={prevTokenUsage()}
                    groupState={group()}
                    coordinatorOrigin={props.taskOrigin()}
                  />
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
          <TaskBranchAndPending branch={props.checkoutBranch} hasUser={() => props.groupedOar().some((entry) => entry.kind === "user")} pending={props.unechoedInputs} />
          <QueuedOarInputsList
            items={props.queuedOarInputs}
            onSendNow={(q) => { const sid = currentTodo()?.oarSessionId; if (sid) void sendQueuedOarInput(sid, q); }}
            onWithdraw={(id) => { const sid = currentTodo()?.oarSessionId; if (sid) void withdrawQueuedOarInput(sid, id); }}
          />
          <OfflineOutboxList items={props.offlineWorkerMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
          <If when={oarReconnecting()}>
            <TraceReconnecting />
          </If>
          <If when={anchoredArtifacts().unanchored.length > 0}>
            <View class="w-full gap-2 pr-6">
              <Each of={anchoredArtifacts().unanchored} key={(page) => page.key}>
                {(page) => <PageCard part={page()} drawn />}
              </Each>
            </View>
          </If>
          <If when={currentTodo()?.app && !helperView()}>
            <TaskAppCards todoIds={[currentTodo()!.id]} />
          </If>
          <View class="w-full gap-1.5">
            <MachineHandoffBanner />
            <TaskLimitNotice todo={currentTodo} state={props.taskAccount} />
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
              (props.isOarView() &&
                !helperView() &&
                !oarLoading() &&
                !oarError() &&
                props.groupedOar().length === 0 &&
                props.unechoedInputs().length === 0 &&
                Boolean(preparingLabel(currentTodo()?.execution?.preparing)))),
        )
      }
      request={props.taskRequest}
      origin={props.taskOrigin}
      todo={currentTodo}
    />
    </>
  );
}
