import { type JSX, Clipboard, computed, signal, Text, View, type ViewRef } from "nsh";
import { renderAttachmentTokensToLabels } from "../../../../packages/shared/src/attachment-token";
import { RUNNER_OFFLINE_NOTICE_PREFIX } from "../../../../packages/shared/src/protocol/prompt-protocol-markers";
import type { CairnArtifact, CairnMessage } from "../api/types";
import { collectOutputs } from "../lib/outputs";
import { questionCardOf, settledCard } from "../lib/pending-question";
import { secretCardOf } from "../lib/secret-card";
import {
  extractMessageText,
  extractRunnerOfflineNotice,
  formatMessageTime,
  formatRelativeAge,
  turnFailureOf,
  turnFailureText,
} from "../lib/format";
import { readReply, type ReplyPart, splitReply } from "../lib/message-attachments";
import { phrase } from "../lib/phrase";
import { fillWords, UiView } from "../lib/reply-ui/element";
import { runScripts, type Scope } from "../lib/reply-ui/evaluate";
import { hostOf, LIVE_REPLY, memoryOf } from "../lib/reply-ui/memory";
import { readableReply } from "../lib/reply-ui/readable";
import {
  extractMessageWorkSteps,
  messageDuration,
  type PlacedWork,
  type StepTokenUsage,
  type TraceItem,
  usageText,
  visibleReply,
  type WorkStep,
} from "../lib/work-trace";
import {
  activeTodos,
  type ModelSwitchMark,
  openNativeMenu,
  retryingTurn,
  retryLastTurn,
  settledQuestions,
} from "../store/app-store";
import { openTask } from "../ui/task-menu";
import { MessageActions } from "../ui/copy-button";
import { ModelMark } from "../ui/icons";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { NoticeCard } from "../ui/notice-card";
import type { FindBlock } from "../lib/conversation-find";
import { FindableText, markdownText, plainFindText, REPLY_MARKDOWN } from "./ConversationFind";
import { DiagramBlock, drawingOf, LivePage } from "./LiveBlocks";
import { DeskHere } from "./ComposerDesk";
import { AttachmentImage, OutputCard, ReplyFile, UserBubble, userWords } from "./MessageAttachments";
import { QuestionInConversation } from "./QuestionPanel";
import { Appear } from "../ui/appear";
import { SecretCard } from "./SecretCard";
import { ReplyWaiting, UiPart } from "./ReplyUi";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";
import { isSpokenId } from "../lib/spoken-message";
import { READING } from "../ui/surface-tokens";

const TEXTVIEW_MENU = [
  { id: "copy", label: "复制" },
  { id: "quote", label: "引用追问" },
] as const;

const QUOTED_CHARS = 200;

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
          text: markdownText(part.text),
        }]
      : [],
  );

function ReplyText(props: { text: string; findKey: string; streaming?: boolean; spoken?: boolean }) {
  const desk = DeskHere();
  return (
    <FindableText
      findKey={props.findKey}
      markdown={props.text}
      spoken={props.spoken}
      options={{ ...REPLY_MARKDOWN, streaming: props.streaming ?? false }}
      links="open"
      selectable
      contextMenu={TEXTVIEW_MENU.filter((item) => item.id !== "quote" || desk)}
      onContextMenuSelect={(e) => {
        if (e.id === "quote") desk?.quote.set({ text: props.text.slice(0, QUOTED_CHARS) });
      }}
      class={`${READING} text-foreground/85`}
    />
  );
}

export const livePageId = signal<string | null>(null);

function ReplyPartView(props: { spoken?: boolean; part: ReplyPart; msgId: string; scope: Scope | null; streaming?: boolean; onReach?: () => void; livePageId?: string | null }) {
  const activePageId = () => (props.livePageId !== undefined ? props.livePageId : livePageId());
  const text = () => (props.part.kind === "text" ? (props.scope ? fillWords(props.part.text, props.scope) : props.part.text) : null);
  const view = () => (props.part.kind === "ui" && props.scope ? new UiView(props.part.node, props.scope, props.streaming) : null);
  const image = () => (props.part.kind === "image" ? props.part : null);
  const file = () => (props.part.kind === "file" && props.part.attachmentId !== activePageId() ? props.part : null);
  const page = () => (props.part.kind === "file" && props.part.attachmentId === activePageId() ? props.part : null);
  const source = () => (props.part.kind === "diagram" ? props.part.source : null);
  const drawing = computed(() => (source() === null ? null : drawingOf(source()!)));
  return (
    <View>
      <If when={text()}>{(value) => <ReplyText text={value()} findKey={findKeyOf(props.msgId, props.part.key)} streaming={props.streaming} spoken={props.spoken} />}</If>
      <If when={view()}>{(value) => <View onMouseMove={() => props.onReach?.()}><Appear fresh={props.streaming ?? false}><UiPart view={value()} /></Appear></View>}</If>
      <If when={image()}>{(value) => <AttachmentImage image={value()} />}</If>
      <If when={file()}>{(value) => <ReplyFile part={value()} />}</If>
      <If when={page()}>{(value) => <LivePage part={value()} />}</If>
      <If when={drawing()}>{(value) => <DiagramBlock drawing={value()} source={source() ?? ""} />}</If>
      <If when={source() !== null && !drawing()}>
        <ReplyText text={`\`\`\`mermaid\n${source()}\n\`\`\``} findKey={findKeyOf(props.msgId, props.part.key)} />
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

function ReplyBody(props: { spoken?: boolean; text: string; msgId: string; streaming?: boolean; onReach?: () => void; livePageId?: string | null }) {
  const reply = computed(() => readReply(props.text));
  let running = false;
  const desk = DeskHere();
  const host = hostOf(() => memoryOf(props.msgId, props.text), () => running, (text) => desk?.draft(text));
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
        {(part, index) => <ReplyPartView spoken={props.spoken && index() === reply().parts.findIndex((one) => one.kind === "text")} part={part()} msgId={props.msgId} scope={scope()} streaming={props.streaming} onReach={props.onReach} livePageId={props.livePageId} />}
      </Each>
      <If when={props.streaming && reply().waiting}><ReplyWaiting /></If>
    </>
  );
}

export function LiveReply(props: { spoken?: boolean; text: string; onTouch?: () => void }) {
  return (
    <View testID="live-reply" onTouchStart={() => props.onTouch?.()} class="w-full pr-6 gap-3">
      <ReplyBody spoken={props.spoken} text={props.text} msgId={LIVE_REPLY} streaming onReach={() => props.onTouch?.()} />
    </View>
  );
}

export function AssistantReply(props: { spoken?: boolean; text: string; msgId: string; at?: string | number | null; leadsOn?: boolean; latest?: boolean; tokenUsage?: StepTokenUsage; livePageId?: string | null }) {
  const desk = DeskHere();
  const openMenu = (at: { x: number; y: number }) => {
    const words = readableReply(props.text);
    openNativeMenu(
      [
        { label: "复制全文", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(words) },
        desk && {
          label: "引用追问",
          symbol: "quote.bubble",
          onSelect: () => {
            desk.quote.set({ text: words.slice(0, QUOTED_CHARS) });
            desk.focus();
          },
        },
      ],
      at,
    );
  };
  return (
    <View testID="assistant-bubble" class="group w-full pr-6 gap-1.5" onContextMenu={(e) => openMenu(e.pagePosition)}>
      <ReplyBody spoken={props.spoken} text={props.text} msgId={props.msgId} livePageId={props.livePageId} />
      <If when={!props.leadsOn}>
        <MessageActions
          testID="copy-reply"
          text={() => renderAttachmentTokensToLabels(readableReply(props.text))}
          label={traceText().copyReply}
          copiedLabel={traceText().copied}
          time={formatMessageTime(props.at)}
          usage={props.tokenUsage ? usageText(props.tokenUsage) : undefined}
          alwaysVisible={props.latest}
          class="-ml-1.5"
        />
      </If>
    </View>
  );
}

export function OarRecordRow(props: { item: TraceItem; origin?: JSX.Element; dedupImageNames?: ReadonlySet<string>; tokenUsage?: StepTokenUsage; livePageId?: string | null; spoken?: boolean }) {
  const it = () => props.item;

  return (
    <View class={it().kind === "user" ? "items-end" : "items-start gap-2 w-full"}>
      <If when={it().kind === "user"}>
        <UserBubble text={it().text} at={it().at} findKey={it().key} origin={props.origin} spoken={it().spoken} />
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
        <AssistantReply spoken={props.spoken} text={it().text} msgId={it().key} at={it().at} tokenUsage={props.tokenUsage} livePageId={props.livePageId} />
      </If>

      <If when={it().kind === "error"}>
        <EventDivider testID="oar-error-divider">
          <Text class="shrink text-body text-muted-foreground" style={{ numberOfLines: 2 }}>
            {it().text}
          </Text>
        </EventDivider>
      </If>

      <If when={it().kind === "question" || it().kind === "approval"}>
        <NoticeCard
          tone="waiting"
          title={it().title || (it().kind === "approval" ? traceText().approval : traceText().question)}
          detail={it().text}
        />
      </If>
    </View>
  );
}

const OUTPUT_CARD_PX = 260;

export function OutputCards(props: { items: CairnArtifact[] }) {
  const outputs = computed(() => collectOutputs(props.items, []));
  return (
    <If when={outputs().length > 0}>
      <View testID="output-cards" class="w-full flex-row flex-wrap gap-3">
        <Each of={outputs()} key={(output) => output.key}>
          {(output) => <OutputCard output={output()} among={outputs()} width={OUTPUT_CARD_PX} thumbnail />}
        </Each>
      </View>
    </If>
  );
}

export function ConversationMessage(props: {
  message: CairnMessage;
  latest: boolean;
  workState?: (steps: WorkStep[]) => TraceItem["state"];
  leadsOn?: boolean;
  spoken?: boolean;
  onSecretView?: (requestId: string, view: ViewRef | undefined) => void;
  livePageId?: string | null;
  onSwapModel: () => void;
}) {
  const isUser = () => props.message.role === "user";
  const text = () => extractMessageText(isUser() ? props.message.content : visibleReply(props.message.content));
  const steps = () => (isUser() ? [] : extractMessageWorkSteps(props.message));
  const question = () => {
    const card = questionCardOf(props.message.content);
    return card && settledCard(card, settledQuestions().get(card.requestId));
  };
  const secret = () => (isUser() ? null : secretCardOf(props.message.content));
  return (
    <View class={isUser() ? "items-end" : "items-start gap-2"}>
      <TurnFailureRow message={props.message} latest={props.latest} onSwapModel={props.onSwapModel} />
      <If when={extractRunnerOfflineNotice(props.message.content)}>{(notice) => <RunnerOfflineNoticeCard notice={notice()} />}</If>
      <If when={isUser()}>
        <UserBubble text={text()} at={props.message.createdAt} findKey={props.message.id} spoken={isSpokenId(props.message.clientMessageId)} />
      </If>
      <If when={steps().length > 0}>
        <WorkTraceDisclosure
          testID="message-work"
          steps={steps()}
          state={props.workState?.(steps())}
          durationMs={messageDuration(props.message.content)}
        />
      </If>
      <If when={question()}>{(card) => <QuestionInConversation card={card()} />}</If>
      <If when={secret()}>
        {(card) => <SecretCard card={card()} onView={(view) => props.onSecretView?.(card().requestId, view)} />}
      </If>
      <If when={!isUser() && !question() && !secret() && text().length > 0}>
        <AssistantReply
          spoken={props.spoken}
          text={text()}
          msgId={props.message.id}
          at={props.message.createdAt}
          leadsOn={props.leadsOn}
          latest={props.latest}
          tokenUsage={props.message.tokenUsage ?? undefined}
          livePageId={props.livePageId}
        />
      </If>
    </View>
  );
}

export interface QueuedMessage {
  id: string;
  text: string;
  spoken: boolean;
  sendNow: () => Promise<unknown>;
}

export function QueuedMessages(props: { messages: readonly QueuedMessage[] }) {
  return (
    <Each of={props.messages} key={(message) => message.id}>
      {(message) => (
        <View class="items-end">
          <UserBubble text={message().text} spoken={message().spoken} onSendQueued={message().sendNow} />
        </View>
      )}
    </Each>
  );
}

export function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <EventDivider testID={`model-switch-${props.mark.id}`}>
      <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
      <Text class="text-read text-muted-foreground">已切换到 {props.mark.label}</Text>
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
            <Text class="shrink text-read text-muted-foreground" style={{ numberOfLines: 1 }}>
              {v().title}
            </Text>
            <If when={props.latest}>
              <If when={v().swap}>
                <DividerAction testID="turn-failure-swap" label="换模型" onPress={props.onSwapModel} />
              </If>
              <DividerAction
                testID="turn-failure-retry"
                label={retryingTurn() ? "重试中…" : "重试"}
                disabled={retryingTurn()}
                onPress={() => void retryLastTurn()}
              />
            </If>
          </EventDivider>
          <If when={v().why}>
            <Text class="self-center max-w-[560px] text-center text-note leading-[18px] text-muted-foreground">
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
        <Text class="shrink text-body text-muted-foreground" style={{ numberOfLines: 1 }}>
          {n().backAt !== null ? phrase`${n().machineName} 已恢复在线` : phrase`${n().machineName} 已离线`}
        </Text>
        <If when={n().todos.length > 0}>
          <Each of={n().todos} key={(t) => t.id}>
            {(t) => (
              <DividerAction
                testID={`${RUNNER_OFFLINE_NOTICE_PREFIX}todo-${t().id}`}
                label={`${t().title}${t().state === "moved" ? "（已改派）" : ""}`}
                onPress={() => {
                  const found = activeTodos().find((x) => x.id === t().id);
                  openTask(found ?? { id: t().id, title: t().title, projectId: null });
                }}
              />
            )}
          </Each>
        </If>
      </EventDivider>
      <Text class="self-center max-w-[560px] text-center text-body leading-[18px] text-muted-foreground">
        {n().backAt !== null
          ? "已触发待恢复任务的续连检查。"
          : n().lastSeenAt > 0
            ? `最后在线 ${formatRelativeAge(n().lastSeenAt)} · ${n().todos.filter((t) => t.state === "waiting").length} 个任务等待恢复`
            : "尚未连接到服务器"}
      </Text>
    </View>
  );
}
