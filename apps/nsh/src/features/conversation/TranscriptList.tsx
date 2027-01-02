import { computed, type JSX, type ScrollRef, Text, View, type ViewRef, type ViewStyle } from "nsh";
import type { CairnMessage } from "../../api/types";
import { t } from "../../i18n";
import { extractMessageText } from "../../lib/format";
import { isGroupedUserPair, shouldShowChiefTimeDivider } from "../../lib/message-grouping";
import type { taskOriginConversation } from "../../lib/task-origin";
import type { createSelectionHandlers, TranscriptScroller } from "../../lib/transcript-pane";
import { projectWorkTrace, visibleReply } from "../../lib/work-trace";
import { EmptyState } from "../../ui/search-field";
import { LoadingLine, SkeletonMessages } from "../../ui/loading";
import { NoticeCard } from "../../ui/notice-card";
import { TimeDivider } from "../../ui/time-divider";
import { TopBarScroll } from "../../ui/top-bar";
import { AssistantReply, SystemInputDivider } from "./ConversationMessageParts";
import { extractAutomationTrigger } from "../../lib/format";
import { AutomationTriggerDivider } from "./AutomationTriggerDivider";
import { UserBubble } from "./MessageAttachments";
import { coordinatorOriginProps } from "../tasks/TaskOriginLink";
import { WorkTraceDisclosure } from "./WorkTrace";

type SelectionHandlers = ReturnType<typeof createSelectionHandlers>;

export interface SideChatTurnItem {
  id: number | string;
  question: string;
  answer: string | null;
  loading: boolean;
  error?: string | null;
  contextTruncated?: boolean;
  createdAt: number;
}

export function TranscriptList(props: {
  testID?: string;
  surface: "background" | "panel" | "translucent";
  foot?: number;
  scrollRef?: (ref: ScrollRef | undefined) => void;
  scroller: TranscriptScroller;
  style?: ViewStyle;
  contentClass?: string;
  contentStyle?: ViewStyle;
  spacerHeight: number;
  onSpacerLayout?: (e: { bounds: { origin: { x: number; y: number }; size: { width: number; height: number } } }) => void;
  onSpacerPress?: () => void;
  children?: JSX.Element;
}) {
  return (
    <TopBarScroll
      testID={props.testID}
      surface={props.surface}
      foot={props.foot}
      ref={props.scrollRef}
      onScroll={props.scroller.onScroll}
      onWheel={props.scroller.onWheel}
      onScrollBarDrag={props.scroller.onScrollBarDrag}
      onScrollDragStart={props.scroller.onScrollDragStart}
      onScrollDragEnd={props.scroller.onScrollDragEnd}
      contentClass={props.contentClass}
      contentStyle={props.contentStyle}
      style={props.style}
    >
      {props.children}
      <View
        onLayout={(e) => {
          if (props.onSpacerLayout) props.onSpacerLayout(e);
          else props.scroller.onSpacerLayout(e.bounds.origin.y + e.bounds.size.height);
        }}
        onPress={props.onSpacerPress}
        style={{ height: props.spacerHeight }}
      />
    </TopBarScroll>
  );
}

export function SideChatTranscriptBody(props: {
  turns: () => readonly SideChatTurnItem[];
  drawnPages: () => ReadonlySet<string>;
  selectionHandlers: SelectionHandlers;
  onReplyView: (key: string, el: ViewRef | null) => void;
}) {
  return (
    <>
      <If when={props.turns().length === 0}>
        <View testID="side-chat-empty" class="flex-1 justify-center">
          <EmptyState title={t("btw.title")} detail={t("btw.emptyState")} />
        </View>
      </If>
      <View class="gap-4">
        <Each of={props.turns()} key={(turn) => String(turn.id)}>
          {(turn) => (
            <View testID={`side-chat-turn-${turn().id}`} class="w-full gap-3">
              <View class="items-end"><UserBubble text={turn().question} at={turn().createdAt} findKey={`side-chat-user-${turn().id}`} selectionHandlers={props.selectionHandlers} /></View>
              <If when={turn().loading && !turn().answer}><LoadingLine testID="side-chat-loading" label={t("btw.thinking")} /></If>
              <If when={turn().answer}>
                {(answer) => (
                  <View
                    selectable
                    onSelectionChange={props.selectionHandlers.forMessage(`side-chat-${turn().id}`)}
                    contextMenu={props.selectionHandlers.contextMenu}
                    ref={(el) => { props.onReplyView(`side-chat-${turn().id}`, el); }}
                  >
                    <AssistantReply text={answer()} msgId={`side-chat-${turn().id}`} at={turn().createdAt} streaming={turn().loading} drawnPages={props.drawnPages()} />
                  </View>
                )}
              </If>
              <If when={!turn().loading && Boolean(turn().contextTruncated) && Boolean(turn().answer)}>
                <Text testID="side-chat-truncated-note" class="text-[11px] leading-[15px] text-muted-foreground">{t("btw.truncatedFallback")}</Text>
              </If>
              <If when={turn().error}>
                {(err) => <Text testID="side-chat-error" class="text-[13px] leading-[19px] text-status-error">{err()}</Text>}
              </If>
            </View>
          )}
        </Each>
      </View>
    </>
  );
}

export function LegacyTaskMessagesBody(props: {
  messages: () => readonly CairnMessage[];
  loading: () => boolean;
  error: () => string | null;
  onRetry: () => void;
  firstUserIdx: () => number;
  taskOrigin: () => ReturnType<typeof taskOriginConversation>;
  drawnPages: () => ReadonlySet<string>;
  selectionHandlers: SelectionHandlers;
  onAssistantView: (key: string, el: ViewRef | null) => void;
}) {
  return (
    <>
      <If when={props.loading()}><SkeletonMessages label={t("taskThread.loadingMessages")} /></If>
      <If when={props.error()}>
        <NoticeCard
          tone="error"
          title={t("taskThread.messagesError")}
          detail={props.error() ?? undefined}
          action={{ testID: "task-thread-retry", label: t("taskThread.retry"), onPress: props.onRetry }}
        />
      </If>
      <View class="gap-0">
        <Each of={props.messages()} key={(m) => m.id}>
          {(msg, idx) => {
            const isUser = () => msg().role === "user";
            const automationTrigger = computed(() => (isUser() ? extractAutomationTrigger(msg().content) : null));
            const systemOriginKind = () => {
              if (!isUser() || automationTrigger()) return null;
              const origin = msg().origin;
              if (origin === "notification") return "notification" as const;
              if (origin === "automation" || origin === "system") {
                if (msg().clientMessageId?.startsWith("schedule-")) return "schedule" as const;
                return /^Scheduled follow-up you set earlier:/i.test(text().trim()) ? ("schedule" as const) : ("system" as const);
              }
              return null;
            };
            const isCoordMsg = () => {
              if (!isUser() || systemOriginKind() !== null) return false;
              const origin = msg().origin;
              if (origin === "synthetic" || origin === "task-prompt" || origin === "coordinator") return true;
              if (origin === "user") return false;
              return idx() === props.firstUserIdx() && props.taskOrigin() !== null;
            };
            const text = computed(() => extractMessageText(isUser() ? msg().content : visibleReply(msg().content)));
            const trace = computed(() => projectWorkTrace({ kind: "message", msg: msg() }));
            const prevMsg = () => props.messages()[idx() - 1];
            const nextMsg = () => props.messages()[idx() + 1];
            const showDivider = () => {
              const prev = prevMsg();
              return shouldShowChiefTimeDivider(
                prev ? { role: prev.role, at: prev.createdAt } : null,
                { role: msg().role, at: msg().createdAt },
              );
            };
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
              <View
                ref={(el) => { if (!isUser()) props.onAssistantView(msg().id, el); }}
                class={`${automationTrigger() || systemOriginKind() ? "w-full" : isUser() ? "items-end" : "items-start gap-2"} ${idx() === 0 ? "" : groupedPrev() ? "mt-1" : "mt-4"}`}
              >
                <If when={showDivider()}><TimeDivider at={msg().createdAt} /></If>
                <If when={automationTrigger()}>
                  {(trigger) => <AutomationTriggerDivider id={msg().id} trigger={trigger()} />}
                </If>
                <If when={systemOriginKind()}>
                  {(kind) => <SystemInputDivider itemKey={msg().id} kind={kind()} text={text()} />}
                </If>
                <If when={isUser() && !automationTrigger() && !systemOriginKind()}>
                  <UserBubble
                    text={text()}
                    at={msg().createdAt}
                    findKey={msg().id}
                    selectionHandlers={props.selectionHandlers}
                    origin={isCoordMsg() ? coordinatorOriginProps(props.taskOrigin(), { isFirst: idx() === props.firstUserIdx() }) : null}
                    groupedPrev={groupedPrev()}
                    groupedNext={groupedNext()}
                    hideFooter={groupedNext() && !isCoordMsg()}
                  />
                </If>
                <If when={!isUser() && trace().steps.length > 0}>
                  <WorkTraceDisclosure testID="task-thread-work-group" steps={trace().steps} durationMs={trace().durationMs} />
                </If>
                <If when={!isUser() && text().length > 0}>
                  <View
                    selectable
                    onSelectionChange={props.selectionHandlers.forMessage(msg().id)}
                    contextMenu={props.selectionHandlers.contextMenu}
                    class="w-full"
                  >
                    <AssistantReply text={text()} msgId={msg().id} at={msg().createdAt} drawnPages={props.drawnPages()} />
                  </View>
                </If>
              </View>
            );
          }}
        </Each>
      </View>
    </>
  );
}
