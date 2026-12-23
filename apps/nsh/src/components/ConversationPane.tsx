import { currentWindow } from "nsh/desktop";
import {
  cleanup,
  Clipboard,
  untracked,
  createMotion,
  Easing,
  effect,
  type JSX,
  platform,
  Scroll,
  signal,
  Storage,
  Text,
  View,
  keymap,
  type Bounds,
  type ViewRef,
  Overlay,
  type ScrollEvent,
  type ScrollRef,
  computed,
  reduceMotion,
} from "nsh";
import { Button, Input, TextView } from "nsh/base";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import { mentionsAsText } from "../lib/mentions";
import { type ThreadLine, threadTranscript } from "../lib/thread-steps";
import { EmptyLine } from "../ui/feedback";
import { dimmedBehind } from "../ui/app-focus";
import { copyThreadLink, renamingTask } from "../ui/task-menu";
import { firstPendingQuestion, questionCardOf } from "../lib/pending-question";
import { REVEAL_MS, Reveal } from "../ui/reveal";
import { createQuestionSession, QuestionActions, QuestionPanel, QuestionReceipt, type QuestionSession } from "./QuestionPanel";
import { ComposerDraftManager, draftScopeForView } from "../lib/composer-drafts";
import { ComposerEditor, type ComposerEditorSession, createComposerEditor } from "../ui/composer-editor";
import { LoadingLine, SkeletonMessages } from "../ui/loading";
import { SearchField } from "../ui/search-field";
import { type FindBlock, screensFromEnd } from "../lib/conversation-find";
import { ComposerSuggestionPanel, createComposerSuggestions, mentionIcon } from "./ComposerSuggestions";
import { ConversationFind, FindableText, findBarRoom, LatestButton, markdownText, plainFindText } from "./ConversationFind";
import { createDockMove, StartPage, startLift } from "./StartPage";
import { DiagramBlock, drawingOf, LivePage } from "./LiveBlocks";
import { AttachmentImage, PendingAttachments, ReplyFile, UserBubble, userWords } from "./MessageAttachments";
import { renderAttachmentTokensToLabels } from "../../../../packages/shared/src/attachment-token";
import { endInView } from "../lib/transcript-follow";
import { COMPOSER_CONTROLS_PX, composerNeedsTwoRows, MODEL_LABEL_MAX_PX, modelButtonWidth, VOICE_BUTTON_PX } from "../lib/composer-layout";
import { createVoiceInput, type VoiceInput } from "../lib/voice-input";
import { VoiceButton, VoiceControls } from "./VoiceControls";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { newestLivePage, type ReplyPart, splitReply } from "../lib/message-attachments";
import {
  extractMessageWorkSteps,
  type WorkStep,
  messageDuration,
  visibleReply,
  childrenOf,
  groupOarRecords,
  isStoredCall,
  type PlacedWork,
  placeCoordinatorWork,
  type TraceItem,
} from "../lib/work-trace";
import { TraceReconnecting, traceText, WorkTraceDisclosure } from "./WorkTrace";
import { placeStartedTasks } from "../lib/started-tasks";
import { TaskGroup } from "./TaskGroup";
import { TaskAccountLimitNotice, TaskAccountPopover } from "./TaskAccountControls";
import { resolveTaskAccountState } from "../lib/task-account";
import { MachineHandoffBanner } from "./MachineHandoffBanner";
import { CopyButton } from "../ui/copy-button";

import type { CairnArtifact, CairnMessage } from "../api/types";
import {
  extractMessageText,
  extractRunnerOfflineNotice,
  formatRelativeAge,
  isPureSystemNoise,
  turnFailureOf,
  turnFailureText,
  phaseTone,
} from "../lib/format";
import {
  appZoom,
  activeRun,
  helperSessions, nativeAgents, helperView, inspectHelper, closeHelper, liveActivity, oarReconnecting, pendingInputs,
  activeView,
  coordinatorDraft,
  artifacts,
  bootstrapData,
  hostConfig,
  chooseConversationModel,
  chooseThinkingLevel,
  connectionError,
  connectionState,
  loginExpired,
  reconnect,
  reconnecting,
  signInAgain,
  currentConversationId,
  currentModelMeta,
  currentOarSession,
  currentProject,
  currentTodo,
  liveStreamText,
  liveStreamThinking,
  loadCurrentMessages,
  loadEarlierRecords,
  hasEarlierRecords,
  earlierLoading,
  messages,
  messagesError,
  messagesLoading,
  type ModelSwitchMark,
  modelSwitchMarks,
  oarError,
  oarLoading,
  oarRecords,
  openNativeMenu,
  openArtifact,
  openSettings,
  pendingAttachments,
  pickAndUploadFiles,
  uploadPastedFiles,
  pickAndUploadImages,
  pickableModelGroups,
  quotedSnippet,
  recentModels,
  retryActiveChief,
  rightOpen,
  rightWidth,
  runTodoAction,
  conversationContext,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  selectView,
  sendingMessage,
  showToast,
  serverAccountHost,
  setRightTab,
  settingsCache,
  sidebarOpen,
  sidebarLaidWidth,
  stopActiveRun,
  retryingTurn,
  retryLastTurn,
  submitMessage,
  viewKeyOf,
  coordinatorRecords,
  followTaskSteps,
} from "../store/app-store";
import { Icon, ModelMark } from "../ui/icons";
import { effortDisplayLabel, ModelPickerControl } from "./ModelPickerControl";
import {
  ContextRing,
  NativePopover,
  NativePressButton,
  glassCapsuleStyle,
  MacButton,
  StatusBadge,
  StatusDot,
} from "../ui/primitives";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { rightSlide, sidebarSlide } from "../ui/panel-slide";
import { COLLAPSED_ACTIONS_RIGHT } from "./Sidebar";
import { FloatingSurface } from "../ui/floating-primitives";
import { OptionDetail, OptionRow } from "../ui/option-row";
import { FILL, NOTICE_CARD_STYLE, OPTION_ROW } from "../ui/surface-tokens";
import { TopBar, TopBarScroll } from "../ui/top-bar";
import { NativeTooltip } from "../ui/native-tooltip";
import { taskStanding, taskTone, withLatinSpaces } from "../lib/task-standing";
import { phrase } from "../lib/phrase";

const isMac = platform.os === "macos";


const TEXTVIEW_MENU = [
  { id: "copy", label: "复制" },
  { id: "quote", label: "引用追问" },
] as const;

function hasComplexMarkdown(text: string): boolean {
  return (
    text.includes("```") ||
    text.includes("\n|") ||
    /^#{1,6}\s/m.test(text) ||
    /^\s*[-*+]\s/m.test(text) ||
    /^\s*\d+\.\s/m.test(text) ||
    /\[[^\]]+\]\([^)]+\)/.test(text) ||
    text.includes("**") ||
    text.includes("`")
  );
}

const findKeyOf = (msgId: string, part: string) => `${msgId}:${part}`;

const userFindBlock = (id: string, text: string): FindBlock => ({ key: id, text: plainFindText(userWords(text)) });

const replyFindBlocks = (id: string, text: string): FindBlock[] =>
  splitReply(text).flatMap((part) =>
    part.kind === "text"
      ? [{ key: findKeyOf(id, part.key), text: hasComplexMarkdown(part.text) ? markdownText(part.text) : plainFindText(part.text) }]
      : [],
  );

function ReplyText(props: { text: string; msgId: string; findKey: string }) {
  return (
    <View>
      <If when={hasComplexMarkdown(props.text)}>
        <FindableText
          findKey={props.findKey}
          markdown={props.text}
          links="open"
          selectable
          contextMenu={[...TEXTVIEW_MENU]}
          onContextMenuSelect={(e) => {
            if (e.id === "quote") quotedSnippet.set({ msgId: props.msgId, text: props.text.slice(0, 200) });
          }}
          class="text-[15px] text-foreground leading-[24px]"
        />
      </If>
      <If when={!hasComplexMarkdown(props.text)}>
        <FindableText findKey={props.findKey} plain={props.text} class="text-[15px] text-foreground leading-[24px]" />
      </If>
    </View>
  );
}

const livePageId = signal<string | null>(null);

function ReplyPartView(props: { part: ReplyPart; msgId: string }) {
  const text = () => (props.part.kind === "text" ? props.part.text : null);
  const image = () => (props.part.kind === "image" ? props.part : null);
  const file = () => (props.part.kind === "file" && props.part.attachmentId !== livePageId() ? props.part : null);
  const page = () => (props.part.kind === "file" && props.part.attachmentId === livePageId() ? props.part : null);
  const source = () => (props.part.kind === "diagram" ? props.part.source : null);
  const drawing = computed(() => (source() === null ? null : drawingOf(source()!)));
  return (
    <View>
      <If when={text()}>{(value) => <ReplyText text={value()} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} />}</If>
      <If when={image()}>{(value) => <AttachmentImage image={value()} />}</If>
      <If when={file()}>{(value) => <ReplyFile part={value()} />}</If>
      <If when={page()}>{(value) => <LivePage part={value()} />}</If>
      <If when={drawing()}>{(value) => <DiagramBlock drawing={value()} source={source() ?? ""} />}</If>
      <If when={source() !== null && !drawing()}>
        <ReplyText text={`\`\`\`mermaid\n${source()}\n\`\`\``} msgId={props.msgId} findKey={findKeyOf(props.msgId, props.part.key)} />
      </If>
    </View>
  );
}

function CoordinatorWork(props: { work: PlacedWork }) {
  return (
    <WorkTraceDisclosure
      testID="coordinator-work"
      steps={props.work.steps}
      state={props.work.state}
      durationMs={props.work.durationMs}
    />
  );
}

function AssistantReply(props: { text: string; msgId: string; startsTasks?: boolean }) {
  return (
    <View testID="assistant-bubble" class="group w-full pr-6 gap-3">
      <Each of={splitReply(props.text)} key={(part) => part.key}>
        {(part) => <ReplyPartView part={part()} msgId={props.msgId} />}
      </Each>
      <If when={!props.startsTasks}>
        <CopyButton
          testID="copy-reply"
          text={() => renderAttachmentTokensToLabels(props.text)}
          label={traceText().copyReply}
          copiedLabel={traceText().copied}
          revealOnHover
          class="-ml-1 -mt-1.5"
        />
      </If>
    </View>
  );
}

function OarRecordRow(props: { item: TraceItem }) {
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
          state={it().state}
        />
      </If>

      <If when={it().kind === "assistant"}>
        <AssistantReply text={it().text} msgId={it().key} />
      </If>

      <If when={it().kind === "error"}>
        <EventDivider testID="oar-error-divider">
          <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 2 }}>
            {it().text}
          </Text>
        </EventDivider>
      </If>

      <If when={it().kind === "question" || it().kind === "approval"}>
        <View
          style={NOTICE_CARD_STYLE}
          class="w-full max-w-[680px] border-[0.5px] border-hairline bg-card px-3.5 py-2.5 gap-1"
        >
          <View class="flex-row items-center gap-2">
            <StatusDot tone="waiting" size={6} />
            <Text class="text-[13px] font-semibold text-foreground">{it().title || (it().kind === "approval" ? traceText().approval : traceText().question)}</Text>
          </View>
          <Text class="text-[13px] text-muted-foreground">{it().text}</Text>
        </View>
      </If>
    </View>
  );
}

function OutputsSummaryCard(props: { items: CairnArtifact[] }) {
  return (
    <If when={props.items.length > 0}>
      <View class="w-full max-w-[540px] rounded-2xl border border-hairline bg-card/60 p-3 gap-2">
        <Text class="text-[13px] font-semibold text-muted-foreground px-1">网页成果</Text>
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
                <Text class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  版本 {art().seq}
                </Text>
              </View>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

export const modelPickerOpen = signal(false);

function ModelSwitchDivider(props: { mark: ModelSwitchMark }) {
  return (
    <EventDivider testID={`model-switch-${props.mark.id}`}>
      <ModelMark provider={props.mark.provider} modelId={props.mark.modelId} size={16} />
      <Text class="text-[14px] text-muted-foreground">已切换到 {props.mark.label}</Text>
    </EventDivider>
  );
}

function TurnFailureRow(props: { message: CairnMessage; latest: boolean }) {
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
                <DividerAction testID="turn-failure-swap" label="换模型" onPress={() => modelPickerOpen.set(true)} />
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
            <Text class="self-center max-w-[560px] text-center text-[12px] leading-[18px] text-muted-foreground">
              {v().why}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

function ModelPickerPopover() {
  const activeEffort = () => selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null;
  return (
    <ModelPickerControl
      open={modelPickerOpen()}
      onOpenChange={(open) => modelPickerOpen.set(open)}
      selectedProvider={selectedModelChoice()?.provider}
      selectedModelId={selectedModelChoice()?.modelId}
      selectedLabel={selectedModelLabel()}
      selectedEffort={activeEffort()}
      thinkingLevels={currentModelMeta()?.thinkingLevels}
      placement="top"
      align="end"
      zoom={appZoom()}
      offset={14}
      popoverTestID="model-picker-browser"
      triggerTestID="model-picker-trigger"
      onChooseModel={(m) => {
        void chooseConversationModel(m.provider, m.modelId, m.label, m.thinkingDefault ?? null);
      }}
      onChooseEffort={(lv) => {
        void chooseThinkingLevel(lv);
      }}
    />
  );
}

function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="发送消息"
      disabled={props.busy}
      onPress={props.onPress}
      class={`h-[34px] w-[34px] rounded-full items-center justify-center shrink-0 ${
        props.enabled ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.11]"
      }`}
    >
      <Icon name="arrow-up" size={20} tone={props.enabled ? "primary-fg" : "muted"} />
    </Button>
  );
}

interface ComposerAction {
  id: string;
  label: string;
  icon: string;
  hint?: string;
  run: () => void;
}

const RIGHT_TOGGLE_ROOM = 42;
const TITLE_GAP = 8;
const collapsedTitleRoom = () => COLLAPSED_ACTIONS_RIGHT - currentWindow().titleBar().left - TITLE_GAP;

function ArrowKeys(props: { onMove: (by: number) => void }) {
  cleanup(keymap.bind({ up: () => props.onMove(-1), down: () => props.onMove(1) }, { when: "always" }));
  return null;
}

function ComposerPlusMenu(props: { quiet: boolean; popupWidth: number; composer: () => ViewRef | undefined }) {
  const open = signal(false);
  const query = signal("");
  const highlighted = signal(0);
  const glyph = createMotion();
  let glyphOpen = false;
  effect(() => {
    void query();
    highlighted.set(0);
  });
  effect(() => {
    const next = open();
    if (next === glyphOpen) return;
    glyphOpen = next;
    void glyph.play({ duration: 160, easing: Easing.out(Easing.cubic), keyframes: { rotate: next ? [0, 45] : [45, 0] } });
  });
  const move = (by: number) => {
    const count = actions().length;
    if (count > 0) highlighted.set((untracked(highlighted) + by + count) % count);
  };

  const mcpCount = () => {
    const raw = settingsCache().apps?.data;
    if (!raw) return 0;
    const arr = Array.isArray(raw) ? raw : ((raw as { connectors?: unknown[] }).connectors ?? []);
    return arr.length;
  };

  const actions = (): ComposerAction[] => {
    const list: ComposerAction[] = [
      { id: "files", label: "文件", icon: "file", run: () => void pickAndUploadFiles() },
      { id: "images", label: "图片", icon: "image", run: () => void pickAndUploadImages() },
      { id: "computers", label: "远程桌面与浏览器", icon: "monitor", run: () => setRightTab("computers") },
      {
        id: "mcp",
        label: "MCP 连接器",
        icon: "plug",
        hint: mcpCount() > 0 ? `${mcpCount()} 个已接入` : "去设置",
        run: () => openSettings("apps"),
      },
    ];
    const q = query().trim().toLowerCase();
    return q ? list.filter((a) => `${a.label} ${a.hint ?? ""}`.toLowerCase().includes(q)) : list;
  };

  const run = (a: ComposerAction) => {
    open.set(false);
    query.set("");
    a.run();
  };

  return (
    <NativePopover
      testID="composer-plus-popover"
      zoom={appZoom()}
      placeAgainst={props.composer}
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (!next) query.set("");
      }}
      width={props.popupWidth}
      estimatedHeight={201}
      placement="top"
      align="start"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativeTooltip text="添加" disabled={open()} testID="tooltip-composer-plus">
          <NativePressButton
            testID="composer-plus-btn"
            active={open()}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel={open() ? "关闭操作菜单" : "添加附件或上下文"}
            class="h-[34px] w-[34px] rounded-full items-center justify-center shrink-0"
          >
            {measure}
            <View
              testID="composer-plus-glyph"
              style={{ transform: glyph.transform }}
            >
              <Icon name="plus-20" size={20} tone={props.quiet ? "muted" : "fg"} />
            </View>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View testID="composer-plus-popover-body" class="w-full">
        <ArrowKeys onMove={move} />
        <View class="p-2">
          <If when={actions().length === 0}>
            <Text class="px-3 py-4 text-[13.5px] text-muted-foreground">没有匹配的操作</Text>
          </If>
          <Each of={actions()} key={(a) => a.id}>
            {(a, index) => (
              <OptionRow
                testID={`composer-action-${a().id}`}
                icon={<Icon name={a().icon} size={OPTION_ROW.iconPx} tone="fg" />}
                label={a().label}
                selected={highlighted() === index()}
                onPress={() => run(a())}
                onMouseMove={() => highlighted.set(index())}
                trailing={
                  <If when={a().hint}>
                    <OptionDetail text={a().hint ?? ""} />
                  </If>
                }
              />
            )}
          </Each>
        </View>
        <View class="border-t-[0.5px] border-foreground/[0.08] px-2.5 py-1.5">
          <SearchField
            testID="composer-plus-search"
            autoFocus
            value={query()}
            onChange={(v) => query.set(v)}
            onSubmit={() => {
              const chosen = actions()[highlighted()];
              if (chosen) run(chosen);
            }}
            submitBehavior="submit"
            placeholder="搜索操作…"
          />
        </View>
      </View>
    </NativePopover>
  );
}

const helperState = (status = "") => traceText().helperStates[status] ?? status;

function WorkerHelpersMenu() {
  const sessions = () => childrenOf(currentTodo()?.oarSessionId ?? "", helperSessions());
  return (
    <If when={sessions().length > 0 || nativeAgents().length > 0}>
      <Button
        testID="show-helpers"
        style={glassCapsuleStyle}
        class="h-7 px-2.5 flex-row items-center gap-1 hover:bg-foreground/[0.055]"
        onPress={() =>
          openNativeMenu([
            ...sessions().map((h) => ({
              label: h.runtime + " · " + helperState(h.status) + " · " + h.id.slice(-6),
              onSelect: () => void inspectHelper(h),
            })),
            ...nativeAgents().map((path) => ({ label: "内置 · " + path.join(" / "), disabled: true })),
          ])
        }
      >
        <Text class="text-[12.5px] font-medium text-muted-foreground">
          {[
            "助手 " + sessions().length,
            ...(nativeAgents().length ? ["内置 " + nativeAgents().length] : []),
          ].join(" · ")}
        </Text>
      </Button>
    </If>
  );
}
function HelperTrace() {
  const h = () => helperView();
  return (
    <If when={h()}>
      <View class="gap-3 w-full" testID="helper-inspector">
        <Button
          testID="close-helper"
          onPress={closeHelper}
          class="self-start flex-row gap-1 items-center"
        >
          <Icon name="chevron-left" size={16} tone="muted" />
          <Text class="text-[14px] text-muted-foreground">
            {traceText().helperBack}　/　{traceText().helper} · {h()?.session.runtime} · {helperState(h()?.session.status)}
          </Text>
        </Button>
        <If when={h()?.error}>
          <Text class="text-[14px] text-status-error">{h()?.error}</Text>
        </If>
        <If when={h()?.loading}>
          <SkeletonMessages label="正在读取助手会话" />
        </If>
        <If when={!h()?.loading && !h()?.error && !h()?.records.length}>
          <Text class="text-[14px] text-muted-foreground">暂无执行记录</Text>
        </If>
        <Each
          of={groupOarRecords(h()?.records ?? [], h()?.session.status === "active")}
          key={(r) => r.key}
        >
          {(item) => <OarRecordRow item={item()} />}
        </Each>
        <If when={h()?.reconnecting}>
          <TraceReconnecting />
        </If>
      </View>
    </If>
  );
}

let readLines: (() => ThreadLine[]) | undefined;

function copyText(text: string, done: string) {
  if (text) void Clipboard.writeText(text);
  showToast(text ? done : "这个对话还没有内容");
}

export function copyConversation() {
  copyText(threadTranscript(readLines?.() ?? [], "Cairn"), "已复制整段对话");
}

export function copyLatestReply() {
  const reply = (readLines?.() ?? []).filter((line) => line.from === "agent" && line.text.trim()).at(-1);
  copyText(reply?.text.trim() ?? "", "已复制最新回复");
}

function ThreadTitleMenu(props: { title: string }) {
  return (
    <Button
      testID="thread-title-trigger"
      onPress={() => {
        const v = activeView();
        const convId = currentConversationId();
        const project = currentProject();
        const todo = currentTodo();
        openNativeMenu([
          {
            label: "刷新对话",
            symbol: "arrow.clockwise",
            onSelect: () => {
              void loadCurrentMessages();
            },
          },
          v.kind !== "worker"
            ? {
                label: "重试本轮",
                symbol: "arrow.triangle.2.circlepath",
                onSelect: () => void retryActiveChief(),
              }
            : false,
          v.kind === "worker" && todo
            ? {
                label: "归档任务",
                symbol: "archivebox",
                onSelect: () => void runTodoAction(todo.id, "archive"),
              }
            : false,
          v.kind === "worker" && todo ? { label: "重命名任务…", symbol: "pencil", onSelect: () => renamingTask.set(todo) } : false,
          { label: "复制链接", symbol: "link", onSelect: () => copyThreadLink(v) },
          { label: "复制整段对话", symbol: "doc.on.doc", onSelect: copyConversation },
          convId || todo?.oarSessionId
            ? {
                label: "复制会话 ID",
                symbol: "number",
                onSelect: () => {
                  void Clipboard.writeText(todo?.oarSessionId ?? convId ?? "");
                },
              }
            : false,
          project
            ? {
                label: "打开所属项目",
                symbol: "folder",
                onSelect: () => selectView({ kind: "project", projectId: project.id }),
              }
            : false,
        ]);
      }}
      class={`h-7 min-w-0 shrink rounded-lg px-2 flex-row items-center gap-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14] transition-colors duration-100 ${dimmedBehind()}`}
    >
      <Text class="min-w-0 shrink text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
        {withLatinSpaces(props.title)}
      </Text>
      <Icon name="chevron-down" size={16} tone="muted" />
    </Button>
  );
}

let composerSession: ComposerEditorSession | undefined;

export function focusComposer() {
  composerSession?.editor.focus();
}

let composerVoice: VoiceInput | undefined;

export function toggleVoiceInput() {
  composerVoice?.toggle();
}

export function ConversationPane() {
  const paneWidth = signal(640);
  const composerHeight = signal(68);
  const narrow = () => paneWidth() < 520;
  const currentDraftScope = () => draftScopeForView(activeView());
  const draftManager = new ComposerDraftManager({
    storage: Storage,
    transport: () => {
      const host = hostConfig();
      const teamId = bootstrapData()?.teamId;
      if (!host || !teamId) return null;
      return {
        load: (scope) => fetchComposerDraft(host, teamId, scope),
        save: (scope, content) => saveComposerDraft(host, teamId, scope, content),
      };
    },
    onDraft: (scope, content) => {
      if (untracked(currentDraftScope) !== scope) return;
      if (untracked(composer.text) === content) return;
      composer.setText(content);
    },
  });
  cleanup(() => draftManager.dispose());
  const composer = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    (next) => draftManager.edit(untracked(currentDraftScope), next),
    mentionIcon,
  );
  composerSession = composer;
  const voice = createVoiceInput({
    editor: composer.editor,
    onProblem: (problem) =>
      showToast(problem.message, {
        tone: "warn",
        action: problem.settings ? { label: "打开系统设置", testID: "voice-open-settings", onPress: () => void openMacPermissionPane("privacy") } : undefined,
      }),
  });
  composerVoice = voice;
  cleanup(voice.leave);
  effect(() => {
    void currentDraftScope();
    untracked(voice.leave);
  });
  const draft = composer.text;
  const suggestions = createComposerSuggestions(composer.editor, { running: () => isRunningNow(), quiet: () => question() !== null, pickModel: () => modelPickerOpen.set(true) });
  effect(() => {
    const scope = currentDraftScope();
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    void host;
    void teamId;
    void draftManager.activate(scope);
  });
  effect(() => {
    const seed = coordinatorDraft();
    if (seed === null || currentDraftScope() !== "chief") return;
    void draftManager.activate("chief").then(() => {
      if (untracked(coordinatorDraft) !== seed) return;
      coordinatorDraft.set(null);
      const text = [untracked(composer.text).trim(), seed].filter(Boolean).join("\n\n");
      composer.setText(text);
      draftManager.edit("chief", text);
      focusComposer();
    });
  });
  const composerWidth = signal(720);
  let composerBarRef: ViewRef | undefined;
  const switchMarksAfter = (visibleId: string | null) => {
    const key = viewKeyOf(activeView());
    const all = messages();
    const anchorOf = (afterId: string | null) => {
      const end = afterId === null ? -1 : all.findIndex((m) => m.id === afterId);
      for (let i = end; i >= 0; i--) if (!isPureSystemNoise(all[i])) return all[i].id;
      return null;
    };
    return modelSwitchMarks().filter((m) => m.viewKey === key && anchorOf(m.afterMessageId) === visibleId);
  };
  const composerPlaceholder = () => voice.active() ? "请说话…" : question() ? (question()!.card.questions[question()!.step()]!.options.length > 0 ? "输入你的回答，或选上面一项…" : "输入你的回答…") : (narrow() ? "发送消息…" : "发送消息，@ 提及工具或 / 输入命令…");
  const composerExpanded = () =>
    composerNeedsTwoRows({
      draft: mentionsAsText(draft()),
      placeholder: composerPlaceholder(),
      composerWidth: composerWidth(),
      controlsWidth: COMPOSER_CONTROLS_PX + (voice.available() ? VOICE_BUTTON_PX : 0) + modelButtonWidth(selectedModelLabel(), effortDisplayLabel(selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null)),
      attachments: pendingAttachments().length + (quotedSnippet() ? 1 : 0),
    });
  let scrollRef: ScrollRef | undefined;

  const selComment = signal("");
  const commentTarget = signal<{ text: string; pageBounds?: Bounds } | null>(null);
  effect(() => {
    const sel = selectionQuote();
    if (sel) {
      commentTarget.set(sel);
      cleanup(
        keymap.bind(
          "mod+c",
          () => {
            if (untracked(selComment).length === 0) void Clipboard.writeText(sel.text);
          },
          { when: "always", passThrough: true },
        ),
      );
      return;
    }
    if (untracked(selComment).trim().length === 0) commentTarget.set(null);
  });
  const stageMotion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  let prevViewKey = "";
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  const farFromLatest = signal(false);
  let pinned = true;
  let settling = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = { y: 0, height: 0 };
  let lastComposerHeight = 68;
  let lastSpacerWidth = -1;

  const workerRunning = () =>
    activeView().kind === "worker" &&
    Boolean(currentTodo()?.oarSessionId) &&
    phaseTone(currentTodo()?.phase) === "running";
  const unechoedInputs = () =>
    pendingInputs().filter((p) => p.sessionId === currentTodo()?.oarSessionId);
  const isRunningNow = () =>
    workerRunning() ||
    Boolean(activeRun()) || liveStreamText().length > 0 || liveStreamThinking();

  effect(() => {
    const v = activeView();
    const key =
      v.kind === "coordinator" ? "coord" : v.kind === "project" ? `p:${v.projectId}` : `w:${v.todoId}`;
    if (key === prevViewKey) return;
    prevViewKey = key;
    prevTailCount = 0;
    pinned = true;
    void stageMotion.play({
      duration: 180,
      easing: Easing.out(Easing.cubic),
      keyframes: { opacity: [0.35, 1], translateY: [5, 0] },
    });
  });

  const onTranscriptScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
    farFromLatest.set(screensFromEnd({ offset: y, viewport: e.size.height, content: e.contentSize.height }) > 1);
    const atEnd = endInView({ offset: y, viewport: e.size.height, content: e.contentSize.height });
    if (atEnd === null) return;
    const movedUp = y < lastScroll.y - 1 && e.contentSize.height >= lastScroll.height;
    lastScroll = { y, height: e.contentSize.height };
    if (movedUp) settling = false;
    if (atEnd) settling = false;
    if (!settling) pinned = atEnd;
  };
  effect(() => {
    const view = helperView();
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevTailCount = 0;
      pinned = true;
    }
    const count = view
      ? view.records.length
      : messages().length + oarRecords().length + coordinatorRecords().length + modelSwitchMarks().length + unechoedInputs().length;
    const streaming = liveStreamText().length;
    if (count === 0 && streaming === 0) return;
    const isInitial = prevTailCount === 0;
    prevTailCount = count + streaming;
    if (!pinned) return;
    settling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settling = false;
    }, 700);
    setTimeout(() => {
      if (!pinned) return;
      scrollRef?.scrollToEnd({ animated: !isInitial });
    }, 60);
  });

  const headerTitle = () => {
    const v = activeView();
    if (v.kind === "coordinator") return "Coordinator";
    if (v.kind === "project") return currentProject()?.name ?? "项目总管";
    return currentTodo()?.title ?? "Worker";
  };

  const coordinatorRunning = () => isRunningNow() || liveActivity().length > 0;
  const coordinatorWork = computed(() =>
    placeCoordinatorWork(
      messages().filter((m) => !isPureSystemNoise(m)),
      coordinatorRecords(),
      coordinatorRunning(),
    ),
  );
  const startedTasks = computed(() =>
    placeStartedTasks(messages().filter((m) => !isPureSystemNoise(m)), bootstrapData()?.todos ?? []),
  );
  const startsTasks = (id: string) => {
    const shown = visibleMessages();
    const next = shown[shown.findIndex((m) => m.id === id) + 1];
    return next ? startedTasks().before.has(next.id) : startedTasks().trailing.length > 0;
  };
  const runningTaskSessions = computed(
    () =>
      [...startedTasks().before.values(), startedTasks().trailing]
        .flat()
        .flatMap((t) => (t.oarSessionId && phaseTone(t.phase) === "running" ? [t.oarSessionId] : []))
        .sort(),
    { equals: (a, b) => a.join() === b.join() },
  );
  effect(() => {
    followTaskSteps(activeView().kind === "worker" ? [] : runningTaskSessions());
  });
  cleanup(() => followTaskSteps([]));
  const coveredSince = () => coordinatorRecords()[0]?.at ?? Number.POSITIVE_INFINITY;
  const visibleMessages = () =>
    messages().filter(
      (m) =>
        !isPureSystemNoise(m) &&
        !startedTasks().calls.has(m.id) &&
        !(isStoredCall(m) && new Date(m.createdAt ?? 0).getTime() >= coveredSince()),
    );
  const chiefWorkState = (id: string, steps: WorkStep[]): TraceItem["state"] => {
    if (steps.some((s) => s.status === "stopped")) return "stopped";
    if (visibleMessages().at(-1)?.id === id && isRunningNow()) return "active";
    return undefined;
  };
  const groupedOar = () => groupOarRecords(oarRecords(), workerRunning());

  const findBlocks = (): FindBlock[] => {
    if (isOarView()) {
      return groupedOar().flatMap((item) => {
        if (item.kind === "user") return [userFindBlock(item.key, item.text)];
        return item.kind === "assistant" ? replyFindBlocks(item.key, item.text) : [];
      });
    }
    return visibleMessages().flatMap((m) => {
      if (m.role === "user") return [userFindBlock(m.id, extractMessageText(m.content))];
      return questionCardOf(m.content) ? [] : replyFindBlocks(m.id, extractMessageText(visibleReply(m.content)));
    });
  };

  readLines = () =>
    isOarView()
      ? groupedOar().flatMap((item): ThreadLine[] => {
          if (item.kind === "user") return [{ from: "owner", text: mentionsAsText(item.text) }];
          return item.kind === "assistant" ? [{ from: "agent", text: item.text }] : [];
        })
      : visibleMessages().flatMap((m): ThreadLine[] => {
          if (m.role === "user") return [{ from: "owner", text: mentionsAsText(extractMessageText(m.content)) }];
          return questionCardOf(m.content) ? [] : [{ from: "agent", text: extractMessageText(visibleReply(m.content)) }];
        });

  const taskRequest = () => (currentTodo()?.request ?? currentTodo()?.spec ?? "").trim();
  const isOarView = () => activeView().kind === "worker" && Boolean(currentTodo()?.oarSessionId);

  effect(() => {
    livePageId.set(newestLivePage((readLines?.() ?? []).flatMap((line) => (line.from === "agent" ? [line.text] : []))));
  });

  const taskAccount = computed(() =>
    resolveTaskAccountState({
      session: currentOarSession(),
      todo: currentTodo(),
      machines: bootstrapData()?.machines ?? [],
      serverHost: serverAccountHost(),
      records: oarRecords(),
    }),
  );
  const canSend = () =>
    draft().trim().length > 0 ||
    pendingAttachments().some((a) => !a.uploading && !a.error && Boolean(a.token));

  const pendingCard = computed(() => (isOarView() ? null : firstPendingQuestion(messages())), {
    equals: (a, b) => a?.requestId === b?.requestId,
  });
  const question = computed(() => {
    const card = pendingCard();
    return card ? createQuestionSession(card) : null;
  });
  const cardShown = signal<QuestionSession | null>(null);
  const paneHeight = signal(0);
  const starting = () =>
    !messagesLoading() && !messagesError() && visibleMessages().length === 0 && connectionState() === "connected" && activeView().kind !== "worker";
  const dockLift = () => (starting() ? startLift(paneHeight(), composerHeight()) : 0);
  const dockMove = createDockMove({ view: () => viewKeyOf(activeView()), lift: dockLift });
  const follow = createMotion({ initial: { translateY: 0 } });
  const followDock = (height: number) => {
    const moved = height - composerHeight();
    composerHeight.set(height);
    if (!cardShown() || !pinned || moved === 0 || reduceMotion()) return;
    void follow.play({ keyframes: { translateY: [moved, 0] }, duration: REVEAL_MS, easing: "easeOut" });
  };
  effect(() => {
    const session = question();
    if (session) cardShown.set(session);
  });
  const answerWithDraft = (session: QuestionSession) => {
    if (session.submit(draft())) {
      composer.setText("");
      void draftManager.clear(currentDraftScope());
    }
  };

  const sendDraft = async () => {
    const asked = question();
    if (asked) {
      answerWithDraft(asked);
      return;
    }
    if (!canSend() || sendingMessage()) return;
    const sentScope = currentDraftScope();
    const quote = quotedSnippet();
    const body = quote ? `> ${quote.text.replace(/\n/g, "\n> ")}\n\n${draft()}` : draft();
    pinned = true;
    const ok = await submitMessage(body);
    if (ok) {
      if (currentDraftScope() === sentScope) {
        composer.setText("");
      }
      void draftManager.clear(sentScope);
      quotedSnippet.set(null);
    }
  };

  const sendSelectionComment = async () => {
    const target = commentTarget();
    const note = selComment().trim();
    if (!target || !note || sendingMessage()) return;
    const ok = await submitMessage(`> ${target.text.replace(/\n/g, "\n> ")}\n\n${note}`);
    if (ok) {
      selComment.set("");
      commentTarget.set(null);
      selectionQuote.set(null);
    }
  };

  return (
    <View testID="conversation-pane" class={`flex-1 bg-background ${sidebarSlide.arriving() ? "" : "overflow-hidden"}`} onLayout={(e) => {
        paneWidth.set(e.bounds.size.width);
        paneHeight.set(e.bounds.size.height);
      }}>
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between gap-2 px-3">
          <View
            class="flex-row items-center gap-2 flex-1 min-w-0"
            style={sidebarSlide.rider(sidebarLaidWidth() - COLLAPSED_ACTIONS_RIGHT)}
          >
            <If when={!sidebarOpen()}><View class="shrink-0" style={{ width: collapsedTitleRoom() }} /></If>
            <ThreadTitleMenu title={headerTitle()} />
            <If when={activeView().kind === "worker" && currentTodo() && !helperView()}>
              <StatusBadge
                label={taskStanding(currentTodo()!)}
                tone={taskTone(currentTodo())}
              />
            </If>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0" style={rightSlide.rider(RIGHT_TOGGLE_ROOM - rightWidth())}>
            <If when={activeView().kind === "worker" && !helperView() && currentTodo()}>
              <TaskAccountPopover state={taskAccount} />
            </If>
            <If when={activeView().kind === "worker" && currentTodo()}>
              <WorkerHelpersMenu />
            </If>
            <If when={!rightOpen()}><View class="w-9 shrink-0" /></If>
          </View>
        </View>
      </TopBar>

      <TopBarScroll
        testID="conversation-scroll"
        ref={(ref) => {
          scrollRef = ref;
        }}
        onScroll={onTranscriptScroll}
        contentClass="w-full max-w-[880px] self-center px-10 pb-5 gap-7"
        contentStyle={{ ...follow.style, paddingTop: 24 + findBarRoom() }}
        style={stageMotion.style}
      >
        <If when={connectionState() === "loading" && !bootstrapData()}>
          <LoadingLine testID="connecting" label="正在连接 Cairn…" />
        </If>

        <If when={connectionState() === "error"}>
          <View
            style={NOTICE_CARD_STYLE}
            class="border-[0.5px] border-hairline bg-card px-4 py-3 gap-1.5"
          >
            <View class="flex-row items-center gap-2">
              <StatusDot tone="error" size={7} />
              <Text class="min-w-0 flex-1 text-[13.5px] font-semibold text-foreground">
                {`${loginExpired() ? "登录已失效" : "连不上服务器"}${bootstrapData() ? "，正在显示上次同步的内容" : ""}`}
              </Text>
              <MacButton
                testID={loginExpired() ? "connection-sign-in" : "connection-retry"}
                label={loginExpired() ? "重新登录" : "重试"}
                busy={reconnecting()}
                onPress={() => (loginExpired() ? signInAgain() : void reconnect())}
              />
            </View>
            <If when={!loginExpired()}>
              <Text class="text-[13px] text-muted-foreground">{`${(connectionError() ?? "").split("，")[0]}，正在自动重新连接。`}</Text>
            </If>
          </View>
        </If>

        <If when={isOarView()}>
          <If when={oarLoading()}>
            <SkeletonMessages label="正在加载任务执行记录" />
          </If>
          <If when={oarError()}>
            <View
              style={NOTICE_CARD_STYLE}
              class="flex-row items-center gap-2.5 border-[0.5px] border-hairline bg-card px-3.5 py-2.5"
            >
              <StatusDot tone="waiting" size={6} />
              <Text class="flex-1 text-[13px] text-foreground">任务记录加载失败：{oarError()}</Text>
            </View>
          </If>
          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            class="gap-4"
          >
            <If when={!helperView()}>
              <If when={hasEarlierRecords()}>
                <Button
                  testID="load-earlier-records"
                  disabled={earlierLoading()}
                  onPress={() => {
                    pinned = false;
                    settling = false;
                    void loadEarlierRecords();
                  }}
                  class="self-center rounded-full px-3 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Text class="text-[13px] text-muted-foreground">
                    {earlierLoading() ? traceText().loadingEarlier : traceText().loadEarlier}
                  </Text>
                </Button>
              </If>
              <Each of={groupedOar()} key={(item) => item.key}>
                {(item) => <OarRecordRow item={item()} />}
              </Each>
              <Each of={unechoedInputs()} key={(p) => p.id}>
                {(p) => (
                  <View class="items-end">
                    <UserBubble text={p().text} />
                  </View>
                )}
              </Each>
              <If when={oarReconnecting()}>
                <TraceReconnecting />
              </If>
              <OutputsSummaryCard items={artifacts()} />
              <View class="w-full gap-1.5">
                <MachineHandoffBanner />
                <TaskAccountLimitNotice state={taskAccount} onOpenModelPicker={() => modelPickerOpen.set(true)} />
              </View>
            </If>
            <HelperTrace />
          </View>
        </If>

        <If
          when={
            activeView().kind === "worker" &&
            !currentTodo()?.oarSessionId &&
            !currentConversationId() &&
            currentTodo()
          }
        >
          <View testID="task-before-log" class="w-full">
            <If when={taskRequest()}>
              {(request) => (
                <View class="w-full items-end">
                  <UserBubble text={request()} />
                </View>
              )}
            </If>
            <If when={!taskRequest()}>
              <EmptyLine text="还没有对话记录" align="center" class="py-10" />
            </If>
          </View>
        </If>

        <If when={!isOarView()}>
          <If when={messagesLoading()}>
            <SkeletonMessages label="正在加载对话记录" />
          </If>

          <If when={messagesError() && connectionState() !== "error"}>
            <View
              style={NOTICE_CARD_STYLE}
              class="flex-row items-center gap-2.5 border-[0.5px] border-hairline bg-card px-3.5 py-2.5"
            >
              <StatusDot tone="waiting" size={6} />
              <Text class="min-w-0 flex-1 text-[13px] text-foreground">消息加载失败：{messagesError()}</Text>
              <MacButton testID="messages-retry" label="重试" onPress={() => void loadCurrentMessages()} />
            </View>
          </If>

          <View
            selectable
            onSelectionChange={(e) => {
              if (e.dragging) return;
              const t = e.text.trim();
              selectionQuote.set(t.length > 0 ? { text: t, pageBounds: e.pageBounds } : null);
            }}
            selectionMenu={[
              {
                label: "引用追问",
                symbol: "quote.bubble",
                onSelect: () => {
                  const s = selectionQuote();
                  if (s) {
                    selectionQuote.set(null);
                    quotedSnippet.set({ msgId: "menu", text: s.text });
                    focusComposer();
                  }
                },
              },
            ]}
            class="gap-5"
          >
            <Each of={switchMarksAfter(null)} key={(m) => m.id}>
              {(mark) => <ModelSwitchDivider mark={mark()} />}
            </Each>
            <Each of={visibleMessages()} key={(m) => m.id}>
              {(msg) => {
                const isUser = () => msg().role === "user";
                const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                const workSteps = () => extractMessageWorkSteps(msg());
                const qBlock = () => questionCardOf(msg().content);
                const offlineNotice = () => extractRunnerOfflineNotice(msg().content);
                return (
                  <View class="gap-5">
                  <If when={coordinatorWork().before.get(msg().id)}>{(work) => <CoordinatorWork work={work()} />}</If>
                  <If when={startedTasks().before.get(msg().id)}>{(tasks) => <TaskGroup tasks={tasks()} />}</If>
                  <View class={isUser() ? "items-end" : "items-start gap-2"}>
                    <TurnFailureRow message={msg()} latest={visibleMessages().at(-1)?.id === msg().id} />
                    <If when={offlineNotice()}>
                      {(notice) => (
                        <View testID="chief-runner-offline" class="w-full gap-1">
                          <EventDivider testID="chief-runner-offline-divider">
                            <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {notice().backAt !== null
                                ? phrase`${notice().machineName} 已恢复在线`
                                : phrase`${notice().machineName} 已离线`}
                            </Text>
                            <If when={notice().todos.length > 0}>
                              <Each of={notice().todos} key={(t) => t.id}>
                                {(t) => (
                                  <DividerAction
                                    testID={`runner-offline-todo-${t().id}`}
                                    label={`${t().title}${t().state === "moved" ? "（已改派）" : ""}`}
                                    onPress={() => selectView({ kind: "worker", todoId: t().id, projectId: null })}
                                  />
                                )}
                              </Each>
                            </If>
                          </EventDivider>
                          <Text class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-muted-foreground">
                            {notice().backAt !== null
                              ? "已触发待恢复任务的续连检查。"
                              : notice().lastSeenAt > 0
                                ? `最后在线 ${formatRelativeAge(notice().lastSeenAt)} · ${notice().todos.filter((t) => t.state === "waiting").length} 个任务等待恢复`
                                : "尚未连接到服务器"}
                          </Text>
                        </View>
                      )}
                    </If>
                    <If when={isUser()}>
                      <UserBubble text={text()} at={msg().createdAt} findKey={msg().id} />
                    </If>
                    <If when={!isUser() && workSteps().length > 0}>
                      <WorkTraceDisclosure testID="chief-work-group" steps={workSteps()} state={chiefWorkState(msg().id, workSteps())} durationMs={messageDuration(msg().content)} />
                    </If>
                    <If when={qBlock()}>{(card) => <QuestionReceipt card={card()} />}</If>
                    <If when={!isUser() && !qBlock() && text().length > 0}>
                      <View
                        class="w-full"
                        onContextMenu={(e) =>
                          openNativeMenu(
                            [
                              {
                                label: "复制全文",
                                symbol: "doc.on.doc",
                                onSelect: () => {
                                  void Clipboard.writeText(text());
                                },
                              },
                              {
                                label: "引用追问",
                                symbol: "quote.bubble",
                                onSelect: () =>
                                  {
                                  quotedSnippet.set({ msgId: msg().id, text: text().slice(0, 200) });
                                  focusComposer();
                                },
                              },
                            ],
                            e.pagePosition,
                          )
                        }
                      >
                        <AssistantReply text={text()} msgId={msg().id} startsTasks={startsTasks(msg().id)} />
                      </View>
                    </If>
                  </View>
                  <Each of={switchMarksAfter(msg().id)} key={(m) => m.id}>
                    {(mark) => <ModelSwitchDivider mark={mark()} />}
                  </Each>
                  </View>
                );
              }}
            </Each>

            <If when={coordinatorWork().trailing}>{(work) => <CoordinatorWork work={work()} />}</If>
            <If when={startedTasks().trailing.length > 0}>
              <TaskGroup tasks={startedTasks().trailing} />
            </If>
            <If when={(liveActivity() && coordinatorWork().trailing?.state !== "active") || liveStreamThinking() || liveStreamText().length > 0}>
              <View testID="assistant-streaming" class="w-full max-w-[740px] gap-1.5">
                <If when={liveActivity() || (liveStreamThinking() && !liveStreamText())}>
                  <Text class="text-[13.5px] text-muted-foreground" style={{ numberOfLines: 2 }}>
                    {liveActivity() || traceText().thinking}
                  </Text>
                </If>
                <If when={liveStreamText().length > 0}>
                  <TextView
                    markdown={liveStreamText()}
                    links="open"
                    selectable
                    options={{ streaming: true }}
                    class="text-[16px] text-foreground leading-[25px]"
                  />
                </If>
              </View>
            </If>
          </View>
        </If>

        <View
          onLayout={(e) => {
            const ch = composerHeight();
            const sw = e.bounds.size.width;
            const composerResized = ch !== lastComposerHeight;
            const widthResized = lastSpacerWidth >= 0 && sw !== lastSpacerWidth;
            lastComposerHeight = ch;
            lastSpacerWidth = sw;
            if (pinned && (settling || isRunningNow() || composerResized || widthResized)) {
              scrollRef?.scrollToEnd({ animated: false });
            }
          }}
          style={{ height: Math.max(0, composerHeight() - 12) }}
        />
      </TopBarScroll>
      <ConversationFind conversation={viewKeyOf(activeView())} blocks={findBlocks} onClose={focusComposer} />

      <If when={!helperView()}>
      <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
        {(sel) => (
          <Overlay anchor={sel().pageBounds} placement="top" offset={6} onCancel={() => {
            selComment.set("");
            commentTarget.set(null);
          }}>
            <FloatingSurface
              preset="composer"
              testID="selection-comment"
              width={400}
              style={{ borderRadius: 999 }}
              class="h-[46px] flex-row items-center gap-1 pl-4 pr-2"
            >
              <Input
                testID="selection-comment-input"
                autoFocus
                value={selComment()}
                onChange={(e) => selComment.set(e.value)}
                placeholder="针对这段话提问"
                submitBehavior="submit"
                onSubmit={() => void sendSelectionComment()}
                class="min-w-0 flex-1 text-[15px] text-foreground"
              />
              <SendButton
                testID="selection-comment-send"
                enabled={selComment().trim().length > 0}
                busy={sendingMessage()}
                onPress={() => void sendSelectionComment()}
              />
            </FloatingSurface>
          </Overlay>
        )}
      </If>

      <If when={starting()}>
        <StartPage
          projectName={activeView().kind === "project" ? (currentProject()?.name ?? "该项目") : null}
          lift={dockLift()}
          dockHeight={composerHeight()}
          onPrompt={(text) => {
            composer.setText(text);
            draftManager.edit(currentDraftScope(), text);
            focusComposer();
          }}
        />
      </If>
      <ComposerSuggestionPanel suggestions={suggestions} bottom={dockLift() + composerHeight() + 2} room={paneHeight()} />
      <LatestButton
        shown={farFromLatest()}
        bottom={composerHeight() + 8}
        onPress={() => {
          pinned = true;
          scrollRef?.scrollToEnd({ animated: true });
        }}
      />
      <View
        onLayout={(e) => followDock(e.bounds.size.height)}
        style={{ position: "absolute", bottom: dockLift(), left: 0, right: 0, pointerEvents: "box-none", transform: dockMove.transform }}
        class={`pb-3 pt-1.5 gap-2 ${narrow() ? "px-2.5" : "px-4"}`}
      >
        <View
          class="w-full max-w-[820px] self-center"
          onLayout={(e) => composerWidth.set(e.bounds.size.width)}
        >
          <If when={cardShown()}>
            {(session) => (
              <Reveal open={question() !== null} onClosed={() => cardShown.set(null)}>
                <View class="pb-2">
                  <QuestionPanel session={session()} typing={draft().trim().length > 0} live={question() !== null} />
                </View>
              </Reveal>
            )}
          </If>
          <FloatingSurface
            preset="composer"
            testID="composer-bar"
            surfaceRef={(r) => {
              composerBarRef = r;
            }}
            style={composerExpanded() ? undefined : { borderRadius: 999 }}
            class={composerExpanded() ? "px-2 pt-1.5 pb-2 gap-1" : "h-[46px] flex-row items-center gap-1 px-2"}
          >
            <If when={quotedSnippet()}>
              {(q) => (
                <View
                  testID="composer-quote"
                  style={{ borderCurve: "continuous" }}
                  class="self-start max-w-full flex-row items-center gap-1.5 rounded-[12px] bg-foreground/[0.06] py-1 pl-2.5 pr-1"
                >
                  <Icon name="quote" size={16} tone="muted" />
                  <Text class="min-w-0 shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {q().text}
                  </Text>
                  <Button
                    testID="composer-quote-clear"
                    accessibilityLabel="取消引用"
                    onPress={() => quotedSnippet.set(null)}
                    class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
                  >
                    <Icon name="close" size={12} tone="muted" />
                  </Button>
                </View>
              )}
            </If>
            <If when={pendingAttachments().length > 0}>
              <View class="px-0.5 pt-0.5">
                <PendingAttachments files={pendingAttachments()} />
              </View>
            </If>
            <If when={!composerExpanded()}>
              <View class={dimmedBehind()}>
                <ComposerPlusMenu quiet={question() !== null} popupWidth={composerWidth()} composer={() => composerBarRef} />
              </View>
            </If>
            <ComposerEditor
              testID="composer-input"
              session={composer}
              placeholder={composerPlaceholder()}
              onPasteFiles={(paste) => void uploadPastedFiles(paste)}
              class={`${composerExpanded() ? "mx-2.5 mt-2" : "mx-1.5 min-w-0 flex-1"} ${dimmedBehind()}`}
            />
            <View class={`flex-row items-center gap-0.5 ${composerExpanded() ? "" : "shrink-0"} ${dimmedBehind()}`}>
              <If when={composerExpanded()}>
                <ComposerPlusMenu quiet={question() !== null} popupWidth={composerWidth()} composer={() => composerBarRef} />
                <View class="flex-1" />
              </If>
              <If when={voice.active()}>
                <VoiceControls voice={voice} />
              </If>
              <If when={!voice.active() && voice.available() && question()}>
                <VoiceButton voice={voice} />
              </If>
              <If when={voice.active() ? null : question()}>{(session) => <QuestionActions session={session()} onAnswer={() => answerWithDraft(session())} />}</If>
              <If when={!voice.active() && !question()}>
              <ModelPickerPopover />
              <If when={conversationContext()}>{(context) => <ContextRing context={context()} zoom={appZoom()} />}</If>
              <If when={voice.available()}>
                <VoiceButton voice={voice} />
              </If>
              <If when={isRunningNow() && !canSend()}>
                <Button
                  testID="composer-stop-btn"
                  accessibilityLabel="停止运行"
                  onPress={() => void stopActiveRun()}
                  class="h-8 w-8 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
                >
                  <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
                </Button>
              </If>
              <If when={!isRunningNow() || canSend()}>
                <SendButton testID="composer-send-btn" enabled={canSend()} busy={sendingMessage()} onPress={() => void sendDraft()} />
              </If>
              </If>
            </View>
          </FloatingSurface>
        </View>
      </View>
      </If>
    </View>
  );
}
