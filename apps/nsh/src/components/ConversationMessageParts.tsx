import { computed, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { renderAttachmentTokensToLabels } from "../../../../packages/shared/src/attachment-token";
import { RUNNER_OFFLINE_NOTICE_PREFIX } from "../../../../packages/shared/src/protocol/prompt-protocol-markers";
import type { CairnArtifact, CairnMessage, CairnTodo } from "../api/types";
import {
  extractRunnerOfflineNotice,
  formatMessageTime,
  formatRelativeAge,
  turnFailureOf,
  turnFailureText,
} from "../lib/format";
import { t } from "../i18n";
import { readReply, type ReplyPart, splitReply } from "../lib/message-attachments";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { fillWords, UiView } from "../lib/reply-ui/element";
import { runScripts, type Scope } from "../lib/reply-ui/evaluate";
import { hostOf, LIVE_REPLY, memoryOf } from "../lib/reply-ui/memory";
import { readableReply } from "../lib/reply-ui/readable";
import { type PlacedWork, type StepTokenUsage, type TraceItem, usageText } from "../lib/work-trace";
import { approvalCard } from "../lib/approval";
import { settledCard } from "../lib/pending-question";
import {
  activeTodos,
  type ModelSwitchMark,
  openArtifact,
  quotedSnippet,
  retryingTurn,
  retryLastTurn,
  settledQuestions,
} from "../store/app-store";
import { openTask } from "../ui/task-menu";
import { MessageActions } from "../ui/copy-button";
import { Icon, ModelMark } from "../ui/icons";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { NoticeCard } from "../ui/notice-card";
import type { FindBlock } from "../lib/conversation-find";
import { withoutMarks } from "../../../../packages/shared/src/records/reply-mark";
import { MarkerText } from "../ui/marker-text";
import { FindableText, foundIn, markdownText, markerRuns, plainFindText, REPLY_MARKDOWN } from "./ConversationFind";
import { DiagramBlock, drawingOf, LivePage, WidgetBlock } from "./LiveBlocks";
import { draftInComposer } from "./ConversationComposer";
import { AttachmentImage, ReplyFile, UserBubble, userWords } from "./MessageAttachments";
import { QuestionInConversation } from "./QuestionPanel";
import { Appear } from "../ui/appear";
import { ReplyWaiting, UiPart } from "./ReplyUi";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";
import { READING } from "../ui/surface-tokens";

const textViewMenu = () => [
  { id: "copy", label: t("convParts.copy") },
  { id: "quote", label: t("convParts.quote") },
];

const findKeyOf = (msgId: string, part: string) => `${msgId}:${part}`;

export const userFindBlock = (id: string, text: string): FindBlock => ({
  key: id,
  text: plainFindText(userWords(text)),
});

export const replyFindBlocks = (id: string, text: string): FindBlock[] =>
  splitReply(text).flatMap((part) =>
    part.kind === "text"
      ? [{
          key: findKeyOf(id, part.key),
          text: markdownText(withoutMarks(part.text)),
        }]
      : [],
  );

function ReplyText(props: {
  text: string;
  msgId: string;
  findKey: string;
  streaming?: boolean;
  awaited?: boolean;
  reports?: ReadonlyMap<string, ThreadReportItem>;
  todos?: readonly CairnTodo[];
}) {
  return (
    <FindableText
      findKey={props.findKey}
      markdown={props.awaited ? props.text : withoutMarks(props.text)}
      reports={props.reports}
      todos={props.todos}
      options={{ ...REPLY_MARKDOWN, streaming: props.streaming ?? false }}
      links="open"
      selectable
      contextMenu={textViewMenu()}
      onContextMenuSelect={(e) => {
        if (e.id === "quote") quotedSnippet.set({ msgId: props.msgId, text: withoutMarks(props.text).slice(0, 200) });
      }}
      class={REPLY_TEXT}
    />
  );
}

const REPLY_TEXT = `${READING} text-foreground/85`;

export const livePageId = signal<string | null>(null);

function ReplyPartView(props: {
  part: ReplyPart;
  msgId: string;
  scope: Scope | null;
  streaming?: boolean;
  awaited?: boolean;
  onReach?: () => void;
  livePageId?: string | null;
  reports?: ReadonlyMap<string, ThreadReportItem>;
  todos?: readonly CairnTodo[];
}) {
  const activePageId = () => (props.livePageId !== undefined ? props.livePageId : livePageId());
  const text = () => (props.part.kind === "text" ? (props.scope ? fillWords(props.part.text, props.scope) : props.part.text) : null);
  const marked = () => props.part.kind === "text" && props.part.marked === true;
  const view = () => (props.part.kind === "ui" && props.scope ? new UiView(props.part.node, props.scope, props.streaming) : null);
  const image = () => (props.part.kind === "image" ? props.part : null);
  const file = () => (props.part.kind === "file" && props.part.attachmentId !== activePageId() ? props.part : null);
  const page = () => (props.part.kind === "file" && props.part.attachmentId === activePageId() ? props.part : null);
  const source = () => (props.part.kind === "diagram" ? props.part.source : null);
  const widget = () => (props.part.kind === "widget" ? props.part : null);
  const drawing = computed(() => (source() === null ? null : drawingOf(source()!)));
  return (
    <View>
      <If when={marked() ? null : text()}>{(value) => <ReplyText text={value()} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} streaming={props.streaming} awaited={props.awaited} reports={props.reports} todos={props.todos} />}</If>
      <If when={marked() ? text() : null}>
        {(value) => (
          <If when={foundIn(findKeyOf(props.msgId, props.part.key)) ? null : markerRuns(value())} else={<ReplyText text={value()} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} awaited={props.awaited} reports={props.reports} todos={props.todos} />}>
            {(runs) => <MarkerText runs={runs()} on={props.awaited ?? false} class={REPLY_TEXT} />}
          </If>
        )}
      </If>
      <If when={view()}>{(value) => <View onMouseMove={() => props.onReach?.()}><Appear fresh={props.streaming ?? false}><UiPart view={value()} /></Appear></View>}</If>
      <If when={image()}>{(value) => <AttachmentImage image={value()} />}</If>
      <If when={file()}>{(value) => <ReplyFile part={value()} />}</If>
      <If when={page()}>{(value) => <LivePage part={value()} />}</If>
      <If when={drawing()}>{(value) => <DiagramBlock drawing={value()} source={source() ?? ""} />}</If>
      <If when={widget()}>{(value) => <WidgetBlock widget={value()} streaming={props.streaming ?? false} />}</If>
      <If when={source() !== null && !drawing()}>
        <ReplyText text={`\`\`\`mermaid\n${source()}\n\`\`\``} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} />
      </If>
    </View>
  );
}

export function CoordinatorWork(props: { work: PlacedWork }) {
  return (
    <WorkTraceDisclosure
      testID="coordinator-work"
      steps={props.work.steps}
      state={props.work.state}
      durationMs={props.work.durationMs}
    />
  );
}

function ReplyBody(props: {
  text: string;
  msgId: string;
  streaming?: boolean;
  awaited?: boolean;
  onReach?: () => void;
  livePageId?: string | null;
  reports?: readonly ThreadReportItem[];
  todos?: readonly CairnTodo[];
}) {
  const reply = computed(() => readReply(props.text));
  const reportMap = computed(() => {
    if (!props.reports?.length) return undefined;
    const map = new Map<string, ThreadReportItem>();
    for (const item of props.reports) map.set(item.todoId, item);
    return map;
  });
  let running = false;
  const host = hostOf(() => memoryOf(props.msgId, props.text), () => running, draftInComposer);
  const scope = computed(() => {
    const { parts, scripts } = reply();
    if (scripts.length === 0 && !parts.some((part) => part.kind === "ui")) return null;
    running = true;
    try {
      return runScripts(scripts, host);
    } finally {
      running = false;
    }
  });
  return (
    <>
      <Each of={reply().parts} key={(part) => part.key}>
        {(part) => (
          <ReplyPartView
            part={part()}
            msgId={props.msgId}
            scope={scope()}
            streaming={props.streaming}
            awaited={props.awaited}
            onReach={props.onReach}
            livePageId={props.livePageId}
            reports={reportMap()}
            todos={props.todos}
          />
        )}
      </Each>
      <If when={props.streaming && reply().waiting}><ReplyWaiting /></If>
    </>
  );
}

export function LiveReply(props: { text: string; onTouch?: () => void }) {
  return (
    <View testID="live-reply" onTouchStart={() => props.onTouch?.()} class="w-full pr-6 gap-3">
      <ReplyBody text={props.text} msgId={LIVE_REPLY} streaming onReach={() => props.onTouch?.()} />
    </View>
  );
}

export function AssistantReply(props: {
  text: string;
  msgId: string;
  at?: string | number | null;
  leadsOn?: boolean;
  awaited?: boolean;
  tokenUsage?: StepTokenUsage;
  livePageId?: string | null;
  reports?: readonly ThreadReportItem[];
  todos?: readonly CairnTodo[];
}) {
  return (
    <View testID="assistant-bubble" class="group w-full pr-6 gap-3">
      <ReplyBody text={props.text} msgId={props.msgId} awaited={props.awaited} livePageId={props.livePageId} reports={props.reports} todos={props.todos} />
      <If when={!props.leadsOn}>
        <MessageActions
          testID="copy-reply"
          text={() => renderAttachmentTokensToLabels(readableReply(props.text))}
          label={traceText().copyReply}
          copiedLabel={traceText().copied}
          time={formatMessageTime(props.at)}
          usage={props.tokenUsage ? usageText(props.tokenUsage) : undefined}
          class="-ml-1.5 mt-1"
        />
      </If>
    </View>
  );
}

export function OarRecordRow(props: { item: TraceItem; dedupImageNames?: ReadonlySet<string>; tokenUsage?: StepTokenUsage; livePageId?: string | null }) {
  const it = () => props.item;

  return (
    <View class={it().kind === "user" ? "items-end" : "items-start gap-2 w-full"}>
      <If when={it().kind === "user"}>
        <UserBubble text={it().text} at={it().at} findKey={it().key} />
      </If>

      <If when={it().kind === "work"}>
        <WorkTraceDisclosure
          testID="oar-work-group"
          steps={it().steps ?? []}
          durationMs={it().durationMs}
          dedupImageNames={props.dedupImageNames}
          state={it().state}
        />
      </If>

      <If when={it().kind === "assistant"}>
        <AssistantReply text={it().text} msgId={it().key} at={it().at} tokenUsage={props.tokenUsage} livePageId={props.livePageId} />
      </If>

      <If when={it().kind === "error"}>
        <EventDivider testID="oar-error-divider">
          <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 2 }}>
            {it().text}
          </Text>
        </EventDivider>
      </If>

      <If when={it().approval}>
        {(ask) => (
          <QuestionInConversation
            card={settledCard(approvalCard(ask(), t("approval.title")), settledQuestions().get(ask().requestId))}
            session={null}
            typing={false}
          />
        )}
      </If>

      <If when={(it().kind === "question" || it().kind === "approval") && !it().approval}>
        <NoticeCard
          tone="waiting"
          title={it().title || (it().kind === "approval" ? traceText().approval : traceText().question)}
          detail={it().text}
        />
      </If>
    </View>
  );
}

export function OutputsSummaryCard(props: { items: CairnArtifact[] }) {
  return (
    <If when={props.items.length > 0}>
      <View class="w-full max-w-[540px] rounded-2xl border border-hairline bg-card/60 p-3 gap-2">
        <Text class="text-[13px] font-semibold text-muted-foreground px-1">{t("convParts.webArtifacts")}</Text>
        <Each of={props.items.slice(0, 4)} key={(a) => a.id}>
          {(art) => (
            <Button
              testID={`output-card-${art().id}`}
              onPress={() => void openArtifact(art())}
              class="flex-row items-center gap-3 rounded-xl px-1.5 py-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <View class="h-10 w-10 rounded-xl bg-muted/80 items-center justify-center shrink-0">
                <Icon name="code" size={16} tone="muted" />
              </View>
              <View class="flex-1 min-w-0">
                <Text class="text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                  {art().fileName}
                </Text>
                <Text class="font-mono text-[12px] text-muted-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>
                  {t("convParts.version", { seq: art().seq })}
                </Text>
              </View>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

export function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <EventDivider testID={`model-switch-${props.mark.id}`}>
      <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
      <Text class="text-[14px] text-muted-foreground">{t("convParts.switchedTo", { label: props.mark.label })}</Text>
    </EventDivider>
  );
}

export function TurnFailureRow(props: { message: CairnMessage; latest: boolean; onSwapModel: () => void }) {
  const view = () => {
    const facts = turnFailureOf(props.message.content);
    return facts ? turnFailureText(facts) : null;
  };
  return (
    <If when={view()}>
      {(v) => (
        <View class="w-full gap-1">
          <EventDivider testID="turn-failure">
            <Text class="shrink text-[14px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {v().title}
            </Text>
            <If when={props.latest}>
              <If when={v().swap}>
                <DividerAction testID="turn-failure-swap" label={t("convParts.swapModel")} onPress={props.onSwapModel} />
              </If>
              <DividerAction
                testID="turn-failure-retry"
                label={retryingTurn() ? t("convParts.retrying") : t("convParts.retry")}
                disabled={retryingTurn()}
                onPress={() => void retryLastTurn()}
              />
            </If>
          </EventDivider>
          <If when={v().why}>
            <Text class="self-center max-w-[560px] text-center text-[12px] leading-[18px] text-muted-foreground">
              {v().why}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

export function RunnerOfflineNoticeCard(props: { notice: NonNullable<ReturnType<typeof extractRunnerOfflineNotice>> }) {
  const n = () => props.notice;
  return (
    <View testID="chief-runner-offline" class="w-full gap-1">
      <EventDivider testID="chief-runner-offline-divider">
        <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {n().backAt !== null ? t("convParts.runnerOnline", { name: n().machineName }) : t("convParts.runnerOffline", { name: n().machineName })}
        </Text>
        <If when={n().todos.length > 0}>
          <Each of={n().todos} key={(todo) => todo.id}>
            {(todo) => (
              <DividerAction
                testID={`${RUNNER_OFFLINE_NOTICE_PREFIX}todo-${todo().id}`}
                label={`${todo().title}${todo().state === "moved" ? t("convParts.movedSuffix") : ""}`}
                onPress={() => {
                  const found = activeTodos().find((x) => x.id === todo().id);
                  openTask(found ?? { id: todo().id, title: todo().title, projectId: null });
                }}
              />
            )}
          </Each>
        </If>
      </EventDivider>
      <Text class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-muted-foreground">
        {n().backAt !== null
          ? t("convParts.reconnectChecked")
          : n().lastSeenAt > 0
            ? t("convParts.lastSeenWaiting", {
                age: formatRelativeAge(n().lastSeenAt),
                count: n().todos.filter((t) => t.state === "waiting").length,
              })
            : t("convParts.notConnected")}
      </Text>
    </View>
  );
}
