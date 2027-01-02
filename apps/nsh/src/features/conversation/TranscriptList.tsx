import { type JSX, type ScrollRef, Text, View, type ViewRef, type ViewStyle } from "nsh";
import { t } from "../../i18n";
import type { TranscriptScroller } from "../../lib/transcript-pane";
import { LoadingLine } from "../../ui/loading";
import { EmptyState } from "../../ui/search-field";
import { TopBarScroll } from "../../ui/top-bar";
import { AssistantReply } from "./ConversationMessageParts";
import { UserBubble } from "./MessageAttachments";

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
              <View class="items-end"><UserBubble text={turn().question} at={turn().createdAt} /></View>
              <If when={turn().loading && !turn().answer}><LoadingLine testID="side-chat-loading" label={t("btw.thinking")} /></If>
              <If when={turn().answer}>
                {(answer) => (
                  <View ref={(el) => { props.onReplyView(`side-chat-${turn().id}`, el); }}>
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
