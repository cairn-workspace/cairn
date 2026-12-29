import { Clipboard, computed, View, type ViewRef } from "nsh";
import { liveQuickReplies } from "../../../../../packages/shared/src/protocol/quick-replies";
import { t } from "../../i18n";
import { codeCardOf, isCardMessage, projectCreateCardOf } from "../../lib/code-card";
import { extractAccountSwitchedNotice, extractCompactionNotice, extractMessageText, extractQuotaExhaustedNotice, extractRunnerOfflineNotice, turnFailureOf } from "../../lib/format";
import { isGroupedUserPair, shouldShowChiefTimeDivider } from "../../lib/message-grouping";
import { questionCardOf, settledCard } from "../../lib/pending-question";
import { readableReply } from "../../lib/reply-ui/readable";
import type { placeReportedTasks } from "../../lib/reported-tasks";
import { secretCardOf } from "../../lib/secret-card";
import type { placeStartedTasks } from "../../lib/started-tasks";
import { takeoverCardOf } from "../../lib/takeover-card";
import { projectWorkTrace, type placeCoordinatorWork, type TraceItem, visibleReply, type WorkStep } from "../../lib/work-trace";
import { createSelectionHandlers } from "../../lib/transcript-pane";
import { connectionState, currentConversationId, liveActivity, liveStreamText, loadCurrentMessages, messages, messagesError, messagesLoading, type modelSwitchMarks, openNativeMenu, type outboxForConversation, quotedSnippet, recentSettledReceipts, retryOfflineMessage, sendingMessage, sendQueuedChiefMessage, settledQuestions, submitMessage, withdrawOfflineMessage, withdrawQueuedChiefMessage } from "../../store/app-store";
import { ShimmerText, SkeletonMessages } from "../../ui/loading";
import { NoticeCard } from "../../ui/notice-card";
import { ReplyChips } from "../../ui/reply-chips";
import { Arriving } from "../../ui/reveal";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
import { TimeDivider } from "../../ui/time-divider";
import { CodeCard } from "../preview/CodeCard";
import { focusComposer, modelPickerOpen } from "./ConversationComposer";
import { AssistantReply, CoordinatorWork, LiveReply, ModelSwitchDivider, RunnerOfflineNoticeCard, TurnFailureRow } from "./ConversationMessageParts";
import { CreateProjectCard } from "../projects/CreateProjectCard";
import { HoldingWorkTrace } from "./HoldingUpdatesIndicator";
import { extractAutomationTrigger } from "../../lib/format";
import { AutomationTriggerDivider } from "./AutomationTriggerDivider";
import { UserBubble } from "./MessageAttachments";
import { OfflineOutboxList } from "../shell/OfflineOutboxList";
import { OwnBrowserSetupPanel } from "../preview/OwnBrowserSetupCard";
import { QuestionInConversation, SettledQuestionReceiptRow, type QuestionSession } from "./QuestionPanel";
import { AccountSwitchedDivider, CompactionSummaryDivider, QuotaExhaustedDivider } from "./QuotaRecapDivider";
import { ReportedTaskGroup } from "../tasks/ReportedTaskGroup";
import { SecretCard } from "../settings/SecretCard";
import { TakeoverCard } from "../preview/TakeoverCard";
import { TaskAppCards } from "../tasks/TaskApp";
import { TaskGroup } from "../tasks/TaskGroup";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";

interface ConversationChiefTranscriptProps {
  isOarView: () => boolean;
  switchMarksAfter: (visibleId: string | null) => ReturnType<typeof modelSwitchMarks>;
  visibleMessages: () => ReturnType<typeof messages>;
  queuedChiefIds: () => Set<string>;
  coordinatorWorkBefore: () => ReturnType<typeof placeCoordinatorWork>["before"];
  coordinatorWorkTrailing: () => ReturnType<typeof placeCoordinatorWork>["trailing"];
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

export function ConversationChiefTranscript(props: ConversationChiefTranscriptProps) {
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
  return (
    <If when={!props.isOarView()}>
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
        onSelectionChange={selectionHandlers.onSelectionChange}
        selectionMenu={selectionHandlers.selectionMenu}
        class={`gap-4 ${TEXT_SELECTION_CLASS}`}
      >
        <Each of={props.switchMarksAfter(null)} key={(m) => m.id}>
          {(mark) => <ModelSwitchDivider mark={mark()} />}
        </Each>
        <View class="gap-0">
        <Each of={props.visibleMessages()} key={(m) => m.id}>
          {(msg, idx) => {
            const isUser = () => msg().role === "user";
            const text = computed(() => extractMessageText(isUser() ? msg().content : visibleReply(msg().content)));
            const workTrace = computed(() => projectWorkTrace({ kind: "message", msg: msg() }));
            const qBlock = computed(() => {
              const card = questionCardOf(msg().content);
              return card && settledCard(card, settledQuestions().get(card.requestId));
            });
            const takeoverCard = computed(() => (isUser() ? null : takeoverCardOf(msg().content, msg().id)));
            const offlineNotice = computed(() => extractRunnerOfflineNotice(msg().content));
            const switchedNotice = computed(() => extractAccountSwitchedNotice(msg().content));
            const exhaustedNotice = computed(() => extractQuotaExhaustedNotice(msg().content));
            const compactionNotice = computed(() => extractCompactionNotice(msg().content));
            const automationTrigger = computed(() => (isUser() ? extractAutomationTrigger(msg().content) : null));
            const prevMsg = () => props.visibleMessages()[idx() - 1];
            const nextMsg = () => props.visibleMessages()[idx() + 1];
            const hasBeforeDivider = () => {
              const prev = prevMsg();
              return Boolean(
                props.coordinatorWorkBefore().has(msg().id) ||
                  props.startedTasks().before.has(msg().id) ||
                  props.reportedTasks().standaloneBefore.has(msg().id) ||
                  (prev && props.switchMarksAfter(prev.id).length > 0),
              );
            };
            const hasAfterDivider = () => {
              const next = nextMsg();
              return Boolean(
                props.switchMarksAfter(msg().id).length > 0 ||
                  (next &&
                    (props.coordinatorWorkBefore().has(next.id) ||
                      props.startedTasks().before.has(next.id) ||
                      props.reportedTasks().standaloneBefore.has(next.id))),
              );
            };
            const showDivider = () => {
              const prev = prevMsg();
              return shouldShowChiefTimeDivider(
                prev ? { role: prev.role, at: prev.createdAt } : null,
                { role: msg().role, at: msg().createdAt },
              );
            };
            const groupedPrev = () => {
              const prev = prevMsg();
              if (!prev) return false;
              const blocked = blockedIds();
              return isGroupedUserPair(
                { role: prev.role, at: prev.createdAt },
                { role: msg().role, at: msg().createdAt },
                {
                  prevBlocked: blocked.has(prev.id),
                  currBlocked: blocked.has(msg().id),
                  hasIntervening: hasBeforeDivider(),
                },
              );
            };
            const groupedNext = () => {
              const next = nextMsg();
              if (!next) return false;
              const blocked = blockedIds();
              return isGroupedUserPair(
                { role: msg().role, at: msg().createdAt },
                { role: next.role, at: next.createdAt },
                {
                  prevBlocked: blocked.has(msg().id),
                  currBlocked: blocked.has(next.id),
                  hasIntervening: hasAfterDivider(),
                },
              );
            };
            return (
              <View
                testID={props.highlightedMessageId?.() === msg().id ? `jumped-message-${msg().id}` : undefined}
                ref={(view) => props.onMessageView?.(msg().id, view ?? null)}
                class={`gap-4 ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"} ${props.highlightedMessageId?.() === msg().id ? "-mx-2 rounded-[12px] bg-accent/10 px-2 py-1.5" : ""}`}
              >
                <If when={showDivider()}>
                  <TimeDivider at={msg().createdAt} />
                </If>
                <If when={props.coordinatorWorkBefore().get(msg().id)}>
                  {(work) => <CoordinatorWork work={work()} />}
                </If>
                <If when={props.startedTasks().before.get(msg().id)}>
                  {(tasks) => <TaskGroup tasks={tasks()} />}
                </If>
                <If when={props.reportedTasks().standaloneBefore.get(msg().id)}>
                  {(reports) => (
                    <View class={props.startedTasks().before.has(msg().id) ? "pt-4" : ""}>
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
                <If when={compactionNotice()}>
                  {(notice) => <CompactionSummaryDivider id={msg().id} notice={notice()} />}
                </If>
                <If when={automationTrigger()}>
                  {(trigger) => <AutomationTriggerDivider id={msg().id} trigger={trigger()} />}
                </If>
                <If when={!switchedNotice() && !exhaustedNotice() && !compactionNotice() && !automationTrigger()}>
                  <View class={isUser() ? "items-end" : "items-start gap-2"}>
                  <TurnFailureRow
                    message={msg()}
                    latest={props.visibleMessages().at(-1)?.id === msg().id}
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
                      queued={props.queuedChiefIds().has(msg().id)}
                      queuedId={msg().id}
                      onSendNow={() => void sendQueuedChiefMessage(msg().id)}
                      onWithdraw={() => void withdrawQueuedChiefMessage(msg().id)}
                    />
                  </If>
                  <If when={!isUser() && workTrace().steps.length > 0}>
                    <WorkTraceDisclosure
                      testID="chief-work-group"
                      steps={workTrace().steps}
                      state={props.chiefWorkState(msg().id, workTrace().steps)}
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
                  <If when={isUser() ? null : secretCardOf(msg().content)}>
                    {(card) => (
                      <SecretCard
                        card={card()}
                        onView={(view) => props.onSecretView(card().requestId, view ?? null)}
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
                        leadsOn={props.leadsOn(msg().id)}
                        awaited={msg().id === props.awaitedReply()}
                        interrupted={props.chiefWorkState(msg().id, workTrace().steps) === "stopped"}
                        tokenUsage={msg().tokenUsage ?? undefined}
                        reports={props.reportedTasks().forReply.get(msg().id)}
                      />
                    </View>
                  </If>
                  </View>
                </If>
                <TaskAppCards todoIds={props.appsAfter()(msg().id)} />
                <Each of={props.switchMarksAfter(msg().id)} key={(m) => m.id}>
                  {(mark) => <ModelSwitchDivider mark={mark()} />}
                </Each>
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
            disabled={props.sendingReply() || sendingMessage()}
            keyed={props.draft().trim().length === 0 && !modelPickerOpen()}
            onPick={props.onPickSuggested}
          />
        </If>
        <Each of={recentSettledReceipts().filter((r) => r.threadId === currentConversationId())} key={(r) => r.requestId}>
          {(receipt) => <SettledQuestionReceiptRow receipt={receipt()} />}
        </Each>
        <OfflineOutboxList items={props.offlineConversationMessages} onRetry={(id) => void retryOfflineMessage(id)} onWithdraw={withdrawOfflineMessage} />
        <If when={props.coordinatorWorkTrailing()}>{(work) => <CoordinatorWork work={work()} />}</If>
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
              <LiveReply text={liveStreamText()} onTouch={props.holdStill} reserveActions />
            </If>
          </View>
        </If>
        <OwnBrowserSetupPanel messages={messages()} onSend={(text) => void submitMessage(text, undefined, undefined, { includeComposerAttachments: false })} />
        <HoldingWorkTrace />
      </View>
    </If>
  );
}
