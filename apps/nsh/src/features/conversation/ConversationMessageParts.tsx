import type { OarEntryGroupState } from "../../lib/message-grouping";
import { Clipboard, computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { quotaGatesDispatch } from "../../../../../packages/shared/src/models/account-quota-scope";
import { normalizeModelDisplayName } from "../../../../../packages/shared/src/models/model-display";
import {
  ACCOUNT_SWITCHED_KIND,
  type AccountSwitchedContent,
  accountVendorOfProvider,
} from "../../../../../packages/shared/src/models/runner-accounts";
import { renderAttachmentTokensToLabels } from "../../../../../packages/shared/src/protocol/attachment-token";
import { RUNNER_OFFLINE_NOTICE_PREFIX } from "../../../../../packages/shared/src/protocol/prompt-protocol-markers";
import type { CairnMessage, CairnTodo } from "../../api/types";
import type { TurnErrorSource } from "../../../../../packages/shared/src/protocol/turn-error-copy";
import {
  extractRunnerOfflineNotice,
  formatMessageTime,
  formatRelativeAge,
  providerName,
  turnFailureOf,
  turnFailureText,
} from "../../lib/format";
import { t } from "../../i18n";
import { machineOfflineCheckHint, runnerOfflineTitle } from "../../lib/machine-offline";
import {
  type Attachment,
  collectReplyAttachmentMentions,
  collectReplyMediaPool,
  type GroupedReplyPart,
  groupReplyParts,
  isAttachmentOnlyParts,
  localImage,
  onlyPage,
  readReply,
  type ReadReply,
  type ReplyPart,
  splitReply,
} from "../../lib/message-attachments";
import { parseAttachmentTokenLines } from "../../../../../packages/shared/src/protocol/attachment-token";
import { attachmentOf as attachmentFromToken } from "../../lib/message-attachments";
import type { QuestionAttachment } from "../../lib/pending-question";
import type { UiElement } from "../../lib/reply-ui/parse";
import type { ThreadReportItem } from "../../lib/reported-tasks";
import { fillWords, UiView } from "../../lib/reply-ui/element";
import { runScripts, type Scope } from "../../lib/reply-ui/evaluate";
import { draftScopeForView } from "../../lib/composer-drafts";
import { createReplyUiActions } from "../../lib/reply-ui/cairn-host";
import { hostOf, LIVE_REPLY, memoryOf } from "../../lib/reply-ui/memory";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { activeView } from "../../store/app-store";
import { type TaskOrigin } from "../../lib/task-origin";
import { readableReply } from "../../lib/reply-ui/readable";
import { type ChangedFileEntry } from "../../lib/turn-summary";
import { type PlacedWork, type StepTokenUsage, type SystemInputKind, type TraceItem, usageText } from "../../lib/work-trace";
import { projectWorkTrace } from "../../lib/work-trace";
import { approvalCard } from "../../lib/approval";
import { parseWorkerQuestionAnswer, settledCard } from "../../lib/pending-question";
import {
  allTodos,
  bootstrapData,
  type ModelSwitchMark,
  openNativeMenu,
  quotedSnippet,
  retryingTurn,
  retryLastTurn,
  settledQuestions,
} from "../../store/app-store";
import { openTask } from "../../ui/task-menu";
import { CopyButton, MessageActions } from "../../ui/copy-button";
import { Icon, ModelMark, SourceMark } from "../../ui/icons";
import { DividerAction, EventDivider } from "../../ui/event-divider";
import { NoticeCard } from "../../ui/notice-card";
import type { FindBlock } from "../../lib/conversation-find";
import { normalizeMarks, sanitizeMarks, streamingWithMarks, withoutMarks } from "../../../../../packages/shared/src/protocol/reply-mark";
import { hasInlineUiTag } from "../../lib/reply-ui/inline";
import { MarkerText } from "../../ui/marker-text";
import { FindableText, foundIn, markdownText, markerRuns, plainFindText, REPLY_MARKDOWN } from "./ConversationFind";
import { DiagramBlock, drawingOf, WidgetBlock } from "./LiveBlocks";
import { draftInComposer, focusComposer } from "./ConversationComposer";
import { AttachmentRun, drawnPages, PageCard, UserBubble, userWords } from "./MessageAttachments";
import { QuestionInConversation } from "./QuestionPanel";
import { WorkerQuestionAnswerReceipt } from "./QuestionReceipt";
import { AccountSwitchedDivider, CompactionSummaryDivider } from "./QuotaRecapDivider";
import { Appear } from "../../ui/appear";
import { ReplyMediaContext, ReplyWaiting, UiPart } from "./ReplyUi";
import { coordinatorOriginProps } from "../tasks/TaskOriginLink";
import { FilesChangedCard } from "./TurnSummaryCards";
import { traceText, WorkTraceDisclosure } from "./WorkTrace";
import { READING, TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";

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
  scope?: Scope | null;
  onReach?: () => void;
  reports?: ReadonlyMap<string, ThreadReportItem>;
  todos?: readonly CairnTodo[];
  attachments?: readonly QuestionAttachment[];
}) {
  const quoteHandler = TranscriptQuoteContext();
  return (
    <FindableText
      findKey={props.findKey}
      markdown={props.streaming ? streamingWithMarks(props.text) : props.awaited ? sanitizeMarks(props.text) : withoutMarks(props.text)}
      reports={props.reports}
      todos={props.todos}
      attachments={props.attachments}
      scope={props.scope}
      streaming={props.streaming}
      onReachUi={props.onReach}
      options={{ ...REPLY_MARKDOWN, streaming: props.streaming ?? false }}
      links="open"
      selectable
      contextMenu={textViewMenu()}
      onContextMenuSelect={(e) => {
        if (e.id === "quote") {
          const snippet = { msgId: props.msgId, text: withoutMarks(props.text) };
          if (quoteHandler) quoteHandler.onQuote(snippet);
          else quotedSnippet.set(snippet);
        }
      }}
      class={REPLY_TEXT}
    />
  );
}

const REPLY_TEXT = `${READING} ${TEXT_SELECTION_CLASS} text-foreground/85`;

export { drawnPages };

function collectUiImages(node: UiElement, out: Attachment[], seen: Set<string>) {
  if (node.name === "Image") {
    const srcAttr = node.attrs.find((attr): attr is { name: string; value: import("acorn").Expression | string | true } => "name" in attr && attr.name === "src");
    const rawVal = srcAttr?.value;
    const src =
      typeof rawVal === "string"
        ? rawVal
        : rawVal && typeof rawVal === "object" && rawVal.type === "Literal" && typeof rawVal.value === "string"
          ? rawVal.value
          : "";
    if (src) {
      let item: Attachment | null = null;
      if (src.startsWith("local:") || src.startsWith("file://") || src.startsWith("/")) {
        const cleaned = src.replace(/^local:/, "").replace(/^file:\/\//i, "");
        item = localImage(cleaned, `ui-img-${out.length}`);
      } else {
        const ref = parseAttachmentTokenLines(`![image](${src})`)[0];
        const parsed = ref ? attachmentFromToken(ref, out.length) : null;
        if (parsed?.kind === "image") item = parsed;
      }
      if (item && !seen.has(item.attachmentId)) {
        seen.add(item.attachmentId);
        out.push(item);
      }
    }
  }
  for (const child of node.children) {
    if (child.type === "element") collectUiImages(child, out, seen);
  }
}

function ReplyPartView(props: {
  part: GroupedReplyPart;
  msgId: string;
  scope: Scope | null;
  streaming?: boolean;
  awaited?: boolean;
  onReach?: () => void;
  maxWidth: number;
  mediaPool: readonly Attachment[];
  replyMentions: readonly QuestionAttachment[];
  drawnPages?: ReadonlySet<string>;
  reports?: ReadonlyMap<string, ThreadReportItem>;
  todos?: readonly CairnTodo[];
}) {
  const text = () => (props.part.kind === "text" ? (props.scope ? fillWords(props.part.text, props.scope) : props.part.text) : null);
  const marked = () => props.part.kind === "text" && props.part.marked === true;
  const view = () => (props.part.kind === "ui" && props.scope ? new UiView(props.part.node, props.scope, props.streaming) : null);
  const attachments = () => (props.part.kind === "attachments" ? props.part.items : null);
  const page = () => (props.part.kind === "page" ? props.part.part : null);
  const source = () => (props.part.kind === "diagram" ? props.part.source : null);
  const widget = () => (props.part.kind === "widget" ? props.part : null);
  const drawing = computed(() => (source() === null ? null : drawingOf(source()!)));
  return (
    <View>
      <If when={marked() ? null : text()}>{(value) => <ReplyText text={value()} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} streaming={props.streaming} awaited={props.awaited} scope={props.scope} onReach={props.onReach} reports={props.reports} todos={props.todos} attachments={props.replyMentions} />}</If>
      <If when={marked() ? text() : null}>
        {(value) => (
          <If when={foundIn(findKeyOf(props.msgId, props.part.key)) ? null : markerRuns(normalizeMarks(value()))} else={<ReplyText text={value()} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} awaited={props.awaited} scope={props.scope} onReach={props.onReach} reports={props.reports} todos={props.todos} attachments={props.replyMentions} />}>
            {(runs) => <MarkerText runs={runs()} on={props.awaited ?? false} class={REPLY_TEXT} />}
          </If>
        )}
      </If>
      <If when={view()}>{(value) => <View onMouseMove={() => props.onReach?.()}><Appear fresh={props.streaming ?? false}><UiPart view={value()} /></Appear></View>}</If>
      <If when={attachments()}>{(items) => <AttachmentRun items={items()} among={props.mediaPool} align="start" maxWidth={props.maxWidth} allowPageCard={false} drawnPages={props.drawnPages} />}</If>
      <If when={page()}>{(value) => <PageCard part={value()} drawn={props.streaming || (props.drawnPages ?? drawnPages()).has(value().attachmentId)} align="start" maxWidth={props.maxWidth} />}</If>
      <If when={drawing()}>{(value) => <DiagramBlock drawing={value()} source={source() ?? ""} />}</If>
      <If when={widget()}>{(value) => <WidgetBlock widget={value()} streaming={props.streaming ?? false} />}</If>
      <If when={source() !== null && !drawing()}>
        <ReplyText text={`\`\`\`mermaid\n${source()}\n\`\`\``} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} attachments={props.replyMentions} />
      </If>
    </View>
  );
}

export function CoordinatorWork(props: {
  work: PlacedWork;
  renderCard?: (messageId: string) => JSX.Element | null;
}) {
  const trace = () => projectWorkTrace({ kind: "placed", work: props.work });
  return (
    <WorkTraceDisclosure
      testID="coordinator-work"
      steps={trace().steps}
      state={trace().state}
      durationMs={trace().durationMs}
      renderCard={props.renderCard}
    />
  );
}

function ReplyBody(props: {
  text: string;
  msgId: string;
  streaming?: boolean;
  awaited?: boolean;
  onReach?: () => void;
  drawnPages?: ReadonlySet<string>;
  reports?: readonly ThreadReportItem[];
  todos?: readonly CairnTodo[];
  preRead?: ReadReply;
}) {
  const width = signal(420);
  const reply = computed(() => props.preRead ?? readReply(props.text, { streaming: props.streaming }));
  const groupedParts = computed(() => groupReplyParts(reply().parts, onlyPage(reply().parts)));
  const replyMentions = computed<QuestionAttachment[]>(() => collectReplyAttachmentMentions(reply().parts, props.text));
  const mediaPool = computed(() => {
    const uiImgs: Attachment[] = [];
    const seen = new Set<string>();
    for (const part of reply().parts) {
      if (part.kind === "ui") collectUiImages(part.node, uiImgs, seen);
    }
    return collectReplyMediaPool(reply().parts, props.text, uiImgs);
  });
  const reportMap = computed(() => {
    if (!props.reports?.length) return undefined;
    const map = new Map<string, ThreadReportItem>();
    for (const item of props.reports) map.set(item.todoId, item);
    return map;
  });
  let running = false;
  const host = hostOf(
    () => memoryOf(props.msgId, props.text, draftScopeForView(activeView())),
    () => running,
    createReplyUiActions(draftInComposer, { msgId: props.msgId }),
  );
  const scope = computed(() => {
    const { parts, scripts } = reply();
    if (scripts.length === 0 && !parts.some((part) => part.kind === "ui") && !hasInlineUiTag(props.text)) return null;
    running = true;
    try {
      return runScripts(scripts, host);
    } finally {
      running = false;
    }
  });
  const inlineWidgetStreaming = () => {
    const last = reply().parts.at(-1);
    return last?.kind === "widget" && !last.closed;
  };
  return (
    <ReplyMediaContext.Provider value={mediaPool()}>
      <View
        class="w-full gap-3"
        onLayout={(e) => {
          if (e.bounds.size.width > 0) width.set(e.bounds.size.width);
        }}
      >
        <Each of={groupedParts()} key={(part) => part.key}>
          {(part) => (
            <ReplyPartView
              part={part()}
              msgId={props.msgId}
              scope={scope()}
              streaming={props.streaming}
              awaited={props.awaited}
              onReach={props.onReach}
              maxWidth={width()}
              mediaPool={mediaPool()}
              replyMentions={replyMentions()}
              drawnPages={props.drawnPages}
              reports={reportMap()}
              todos={props.todos}
            />
          )}
        </Each>
        <If when={props.streaming && reply().waiting && !inlineWidgetStreaming()}><ReplyWaiting /></If>
      </View>
    </ReplyMediaContext.Provider>
  );
}

export function LiveReply(props: { text: string; onTouch?: () => void; reserveActions?: boolean }) {
  const quote = TranscriptQuoteContext();
  return (
    <View
      selectable={Boolean(quote)}
      onSelectionChange={quote?.onSelectionChange}
      contextMenu={quote?.contextMenu}
      class="w-full"
    >
      <View testID="live-reply" onTouchStart={() => props.onTouch?.()} class="w-full pr-6 gap-3">
        <ReplyBody text={props.text} msgId={LIVE_REPLY} streaming onReach={() => props.onTouch?.()} />
        <If when={props.reserveActions}>
          <View class="h-6 -ml-1.5 mt-1" />
        </If>
      </View>
    </View>
  );
}

export function AssistantReply(props: {
  text: string;
  msgId: string;
  at?: string | number | null;
  leadsOn?: boolean;
  awaited?: boolean;
  streaming?: boolean;
  interrupted?: boolean;
  tokenUsage?: StepTokenUsage;
  drawnPages?: ReadonlySet<string>;
  reports?: readonly ThreadReportItem[];
  todos?: readonly CairnTodo[];
  changedFiles?: ChangedFileEntry[];
  freshFiles?: boolean;
}) {
  const quoteHandler = TranscriptQuoteContext();
  const reply = computed(() => readReply(props.text, { streaming: props.streaming }));
  const hasCopyableBody = computed(() => props.text.trim().length > 0 && !isAttachmentOnlyParts(reply().parts));
  const openReplyMenu = (e: { pagePosition: { x: number; y: number } }) => {
    if (!hasCopyableBody()) return;
    openNativeMenu(
      [
        {
          label: t("convPane.copyFullText"),
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(readableReply(props.text));
          },
        },
        {
          label: t("convPane.quoteFollowup"),
          symbol: "quote.bubble",
          onSelect: () => {
            const snippet = { msgId: props.msgId, text: readableReply(props.text) };
            if (quoteHandler) quoteHandler.onQuote(snippet);
            else {
              quotedSnippet.set(snippet);
              focusComposer();
            }
          },
        },
      ],
      e.pagePosition,
    );
  };
  return (
    <View
      selectable={Boolean(quoteHandler) && hasCopyableBody()}
      onSelectionChange={hasCopyableBody() ? quoteHandler?.onSelectionChange : undefined}
      contextMenu={hasCopyableBody() ? quoteHandler?.contextMenu : undefined}
      class="w-full"
    >
      <View
        testID="assistant-bubble"
        onContextMenu={openReplyMenu}
        class={`group w-full pr-6 gap-3 ${props.interrupted ? "border-l-2 border-foreground/[0.1] pl-3" : ""}`}
      >
        <ReplyBody text={props.text} msgId={props.msgId} streaming={props.streaming} awaited={props.awaited} drawnPages={props.drawnPages} reports={props.reports} todos={props.todos} preRead={reply()} />
        <If when={(props.changedFiles?.length ?? 0) > 0}>
          <View class="-mt-1">
            <FilesChangedCard files={props.changedFiles!} fresh={props.freshFiles} />
          </View>
        </If>
        <If when={!props.leadsOn && !props.streaming && !props.interrupted && (hasCopyableBody() || Boolean(props.tokenUsage))}>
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
    </View>
  );
}

function resolveOarSwitchNotice(
  item: TraceItem,
  machineId?: string | null,
): AccountSwitchedContent | null {
  const sw = item.accountSwitch;
  if (!sw) return null;
  const machines = bootstrapData()?.machines ?? [];
  const host = (machineId ? machines.find((m) => m.id === machineId) : undefined) ?? machines[0];
  const accounts = host?.capabilities?.accounts?.[sw.vendor]?.accounts ?? [];
  const labelOf = (id: string | undefined, explicit: string | undefined) => {
    if (explicit) return explicit;
    if (!id) return "";
    const entry = accounts.find((a) => a.id === id);
    return entry?.label?.trim() || entry?.identity?.trim() || id;
  };
  return {
    kind: ACCOUNT_SWITCHED_KIND,
    machineId: host?.id ?? machineId ?? "unknown",
    machineName: sw.machineName ?? host?.name?.trim() ?? "",
    vendor: sw.vendor,
    fromLabel: labelOf(sw.fromAccountId, sw.fromLabel),
    toLabel: labelOf(sw.toAccountId, sw.toLabel),
    automatic: sw.automatic,
    moved: 0,
    ...(sw.summary ? { summary: sw.summary } : {}),
    ...(sw.limitedModel ? { limitedModel: sw.limitedModel } : {}),
    ...(sw.limitReason ? { limitReason: sw.limitReason } : {}),
  };
}

export function SystemInputDivider(props: {
  itemKey: string;
  kind: SystemInputKind;
  title?: string;
  text: string;
}) {
  const detailOpen = signal(false);
  const isCatchUp = () => props.kind === "main-catch-up";
  const iconName = () => {
    if (props.kind === "main-catch-up") return "git-branch" as const;
    if (props.kind === "schedule") return "clock" as const;
    if (props.kind === "notification") return "bell" as const;
    return "info" as const;
  };
  const label = () => {
    if (props.kind === "main-catch-up") return t("convParts.mainCatchUpTitle");
    const custom = props.title?.trim();
    if (custom) return custom;
    if (props.kind === "schedule") return t("convParts.systemScheduleTitle");
    if (props.kind === "notification") return t("convParts.systemNotificationTitle");
    return t("convParts.systemInputTitle");
  };
  const hasDetail = () => props.text.trim().length > 0;
  const dividerTestID = () => (isCatchUp() ? "oar-main-catch-up-divider" : "oar-system-input-divider");
  const detailTestID = () =>
    isCatchUp() ? `oar-main-catch-up-detail-${props.itemKey}` : `oar-system-input-detail-${props.itemKey}`;
  const cardTestID = () =>
    isCatchUp() ? `oar-main-catch-up-card-${props.itemKey}` : `oar-system-input-card-${props.itemKey}`;

  return (
    <View class="w-full gap-2">
      <EventDivider testID={dividerTestID()}>
        <Icon name={iconName()} size={15} tone="muted" />
        <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {label()}
        </Text>
        <If when={hasDetail()}>
          <DividerAction
            testID={detailTestID()}
            label={detailOpen() ? t("convParts.hideDetails") : t("convParts.details")}
            onPress={() => detailOpen.update((open) => !open)}
          />
        </If>
      </EventDivider>
      <If when={detailOpen() && hasDetail()}>
        <View
          testID={cardTestID()}
          class="self-center w-full max-w-[560px] bg-card border-[0.5px] border-hairline rounded-[12px] p-3 gap-1.5"
        >
          <Text
            class="font-mono text-[12px] leading-[18px] text-muted-foreground"
            style={{ userSelect: "text" }}
          >
            {props.text}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function OarRecordRow(props: {
  item: TraceItem;
  dedupImageNames?: ReadonlySet<string>;
  tokenUsage?: StepTokenUsage;
  drawnPages?: ReadonlySet<string>;
  groupedPrev?: boolean;
  groupedNext?: boolean;
  hideFooter?: boolean;
  isCoordinator?: boolean;
  coordinatorOrigin?: TaskOrigin | null;
  isFirstOrigin?: boolean;
  groupState?: OarEntryGroupState;
  runtime?: string | null;
  machineId?: string | null;
  changedFiles?: ChangedFileEntry[];
  freshFiles?: boolean;
}) {
  const detailOpen = signal(false);
  const it = () => props.item;
  const isSystemInput = () => it().kind === "user" && (it().sender === "system" || it().systemKind !== undefined);
  const isCoord = () => it().kind === "user" && !isSystemInput() && Boolean(props.groupState ? props.groupState.isCoordinator : props.isCoordinator);
  const isFirstOrigin = () => props.groupState ? props.groupState.isFirstUser && props.coordinatorOrigin !== null && props.coordinatorOrigin !== undefined : Boolean(props.isFirstOrigin);
  const coordOrigin = () =>
    isCoord() ? coordinatorOriginProps(props.coordinatorOrigin, { isFirst: isFirstOrigin() }) : null;
  const workerQa = () => {
    if (it().kind !== "user" || isSystemInput()) return null;
    if (it().questionAnswer) return { payload: it().questionAnswer!, parsed: null };
    const parsed = parseWorkerQuestionAnswer(it().text);
    return parsed ? { payload: null, parsed } : null;
  };
  const errorView = computed(() => {
    if (it().kind !== "error") return null;
    const info = it().errorInfo;
    const provider = info?.provider || props.runtime || undefined;
    const vendor = provider ? accountVendorOfProvider(provider) : null;
    const rawFacts: TurnErrorSource = {
      message: info?.rawMessage ?? it().text,
      ...(info?.failure || info?.code ? { failureCode: info.failure || info.code } : {}),
      ...(provider ? { provider } : {}),
      ...(info?.model ? { model: info.model } : {}),
    };
    const baseCopy = turnFailureText(rawFacts, { role: "worker", resetsAt: info?.resetsAt });
    const perModelLabel =
      baseCopy.kind === "quota" &&
      vendor !== null &&
      !quotaGatesDispatch(vendor) &&
      typeof info?.model === "string" &&
      info.model.trim() !== ""
        ? normalizeModelDisplayName(info.model, info.model)
        : null;
    const facts: TurnErrorSource =
      perModelLabel !== null ? { ...rawFacts, provider: perModelLabel } : rawFacts;
    return {
      facts,
      vendor,
      ...(perModelLabel !== null
        ? turnFailureText(facts, { role: "worker", resetsAt: info?.resetsAt })
        : baseCopy),
    };
  });
  const switchNotice = computed(() =>
    it().kind === "account_switch" ? resolveOarSwitchNotice(it(), props.machineId) : null,
  );

  return (
    <View class={it().kind === "user" && !isSystemInput() ? "items-end" : "items-start gap-2 w-full"}>
      <If when={it().kind === "user" && !isSystemInput()}>
        <If
          when={workerQa()}
          else={
            <UserBubble
              text={it().text}
              briefing={it().briefing}
              at={it().at}
              findKey={it().key}
              origin={coordOrigin()}
              groupedPrev={props.groupState ? props.groupState.groupedPrev : props.groupedPrev}
              groupedNext={props.groupState ? props.groupState.groupedNext : props.groupedNext}
              hideFooter={(props.groupState ? props.groupState.groupedNext : props.hideFooter) && !isCoord()}
            />
          }
        >
          {(qa) => <WorkerQuestionAnswerReceipt payload={qa().payload} parsed={qa().parsed} origin={coordOrigin()} />}
        </If>
      </If>

      <If when={isSystemInput()}>
        <SystemInputDivider
          itemKey={it().key}
          kind={it().systemKind ?? "system"}
          title={it().title}
          text={it().text}
        />
      </If>

      <If when={it().kind === "work"}>
        {() => {
          const trace = () => projectWorkTrace({ kind: "oar", item: it() });
          return (
            <WorkTraceDisclosure
              testID="oar-work-group"
              steps={trace().steps}
              durationMs={trace().durationMs}
              dedupImageNames={props.dedupImageNames}
              state={trace().state}
            />
          );
        }}
      </If>

      <If when={it().kind === "assistant"}>
        <AssistantReply text={it().text} msgId={it().key} at={it().at} streaming={it().streaming} interrupted={it().state === "stopped"} tokenUsage={props.tokenUsage} drawnPages={props.drawnPages} changedFiles={props.changedFiles} freshFiles={props.freshFiles} />
      </If>

      <If when={switchNotice()}>
        {(notice) => <AccountSwitchedDivider id={it().key} notice={notice()} />}
      </If>

      <If when={it().kind === "compaction" && it().compaction}>
        {() => <CompactionSummaryDivider id={it().key} notice={it().compaction!} disableRemoteFetch />}
      </If>

      <If when={errorView()}>
        {(v) => {
          const meta = () => turnFailureMeta(v().facts);
          const hasDetail = () => Boolean(v().facts.message);
          return (
            <View class="w-full gap-2">
              <EventDivider testID="oar-error-divider">
                <If when={v().kind === "quota" && Boolean(v().vendor)}>
                  <SourceMark provider={v().vendor ?? ""} size={14} />
                </If>
                <Text
                  class={`shrink text-[13px] ${v().kind === "quota" ? "font-medium text-status-waiting" : "text-muted-foreground"}`}
                  style={{ numberOfLines: 1 }}
                >
                  {v().title}
                </Text>
                <If when={hasDetail()}>
                  <DividerAction
                    testID={`oar-error-detail-${it().key}`}
                    label={detailOpen() ? t("convParts.hideDetails") : t("convParts.details")}
                    onPress={() => detailOpen.update((open) => !open)}
                  />
                </If>
              </EventDivider>
              <If when={detailOpen() && hasDetail()}>
                <View
                  testID={`oar-error-detail-card-${it().key}`}
                  class="self-center w-full max-w-[560px] bg-card border-[0.5px] border-hairline rounded-[12px] p-3 gap-2"
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text
                      class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                      style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
                    >
                      {meta() || t("convParts.diagnosticTitle")}
                    </Text>
                    <CopyButton
                      testID={`oar-error-copy-${it().key}`}
                      text={() => turnFailureDiagnostic(v().facts)}
                      label={t("convParts.copy")}
                      copiedLabel={t("convParts.copied")}
                    />
                  </View>
                  <Text
                    class="font-mono text-[12px] leading-[18px] text-muted-foreground"
                    style={{ userSelect: "text" }}
                  >
                    {v().facts.message}
                  </Text>
                </View>
              </If>
            </View>
          );
        }}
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

export function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <EventDivider testID={`model-switch-${props.mark.id}`}>
      <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
      <Text class="text-[13px] text-muted-foreground">{t("convParts.switchedTo", { label: props.mark.label })}</Text>
    </EventDivider>
  );
}

function turnFailureMeta(facts: TurnErrorSource): string {
  const parts: string[] = [];
  if (facts.provider) parts.push(providerName(facts.provider));
  if (facts.model) parts.push(facts.model);
  if (typeof facts.elapsedMs === "number" && facts.elapsedMs > 0) {
    parts.push(t("convParts.elapsedSeconds", { seconds: Math.max(1, Math.round(facts.elapsedMs / 1000)) }));
  }
  return parts.join(" · ");
}

function turnFailureDiagnostic(facts: TurnErrorSource): string {
  const meta = turnFailureMeta(facts);
  return meta ? `${meta}\n${facts.message}` : facts.message;
}

export function TurnFailureRow(props: { message: CairnMessage; latest: boolean; busy: boolean; onSwapModel: () => void }) {
  const detailOpen = signal(false);
  const view = () => {
    const facts = turnFailureOf(props.message.content);
    return facts ? { facts, ...turnFailureText(facts) } : null;
  };
  return (
    <If when={view()}>
      {(v) => {
        const meta = () => turnFailureMeta(v().facts);
        const hasDetail = () => Boolean(v().facts.message);
        return (
          <View class="w-full gap-2">
            <EventDivider testID="turn-failure">
              <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {v().title}
              </Text>
              <If when={hasDetail()}>
                <DividerAction
                  testID="turn-failure-detail"
                  label={detailOpen() ? t("convParts.hideDetails") : t("convParts.details")}
                  onPress={() => detailOpen.update((open) => !open)}
                />
              </If>
              <If when={props.latest}>
                <If when={v().swap}>
                  <DividerAction testID="turn-failure-swap" label={t("convParts.swapModel")} onPress={props.onSwapModel} />
                </If>
                <DividerAction
                  testID="turn-failure-retry"
                  label={retryingTurn() ? t("convParts.retrying") : t("convParts.retry")}
                  disabled={retryingTurn() || props.busy}
                  onPress={() => void retryLastTurn()}
                />
              </If>
            </EventDivider>
            <If when={detailOpen() && hasDetail()}>
              <View
                testID="turn-failure-detail-card"
                class="self-center w-full max-w-[560px] bg-card border-[0.5px] border-hairline rounded-[12px] p-3 gap-2"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text
                    testID="turn-failure-detail-meta"
                    class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                    style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
                  >
                    {meta() || t("convParts.diagnosticTitle")}
                  </Text>
                  <CopyButton
                    testID="turn-failure-copy"
                    text={() => turnFailureDiagnostic(v().facts)}
                    label={t("convParts.copy")}
                    copiedLabel={t("convParts.copied")}
                  />
                </View>
                <Text
                  testID="turn-failure-detail-message"
                  class="font-mono text-[12px] leading-[18px] text-muted-foreground"
                  style={{ userSelect: "text" }}
                >
                  {v().facts.message}
                </Text>
              </View>
            </If>
          </View>
        );
      }}
    </If>
  );
}

export function RunnerOfflineNoticeCard(props: { notice: NonNullable<ReturnType<typeof extractRunnerOfflineNotice>> }) {
  const n = () => props.notice;
  return (
    <View testID="chief-runner-offline" class="w-full gap-1">
      <EventDivider testID="chief-runner-offline-divider">
        <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {n().backAt !== null ? t("convParts.runnerOnline", { name: n().machineName }) : runnerOfflineTitle(n().machineName, n().offlineReason)}
        </Text>
        <If when={n().todos.length > 0}>
          <Each of={n().todos} key={(todo) => todo.id}>
            {(todo) => (
              <DividerAction
                testID={`${RUNNER_OFFLINE_NOTICE_PREFIX}todo-${todo().id}`}
                label={`${todo().title}${todo().state === "moved" ? t("convParts.movedSuffix") : ""}`}
                onPress={() => {
                  const found = allTodos().find((x) => x.id === todo().id);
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
      <If when={n().backAt === null && Boolean(machineOfflineCheckHint(n().offlineReason))}>
        <Text testID="chief-runner-offline-hint" class="self-center max-w-[560px] text-center text-[12px] leading-[17px] text-muted-foreground">
          {machineOfflineCheckHint(n().offlineReason)}
        </Text>
      </If>
    </View>
  );
}
