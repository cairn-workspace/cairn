import {
  cleanup,
  computed,
  effect,
  type ScrollEvent,
  type ScrollRef,
  signal,
  Storage,
  Text,
  token,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import type { CairnTodo } from "../api/types";
import { ComposerDraftManager } from "../lib/composer-drafts";
import { deviceName, extractMessageText, isPureSystemNoise, phaseTone } from "../lib/format";
import { findOfflineWorkerMachine } from "../lib/machine-handoff";
import { imageFileNameOf, LOCAL_IMAGE, newestLivePage, readReply } from "../lib/message-attachments";
import { phrase } from "../lib/phrase";
import { resolveTaskAccountState } from "../lib/task-account";
import { preparingLabel, taskStanding, withLatinSpaces } from "../lib/task-standing";
import { endInView, keepsHold, staysPinned } from "../lib/transcript-follow";
import {
  childrenOf,
  extractMessageWorkSteps,
  groupOarRecords,
  messageDuration,
  visibleReply,
} from "../lib/work-trace";
import {
  activeTodos,
  appZoom,
  attachmentsOf,
  chooseTaskModel,
  hasReadyAttachment,
  loadTaskModel,
  type ModelChoiceView,
  modelMetaOf,
  pickAndUploadFiles,
  pickAndUploadImages,
  taskModelOf,
  uploadDroppedUris,
  uploadPastedFiles,
  bootstrapData,
  closeTaskThreadHelper,
  hostConfig,
  inspectTaskThreadHelper,
  loadEarlierTaskThreadRecords,
  loadTaskThreadHandoffTargets,
  openNativeMenu,
  reloadTaskThread,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  sendTaskThreadMessage,
  serverAccountHost,
  stopTaskThreadRun,
  taskThreadOf,
} from "../store/app-store";
import { createComposerEditor, ComposerEditor } from "../ui/composer-editor";
import { wordsSent } from "../lib/message-attachments";
import { createPlaceKeeper } from "../lib/place-keeper";
import { EarlierButton } from "../ui/earlier-button";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { SkeletonMessages } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { NoticeCard } from "../ui/notice-card";
import { glassCapsuleStyle, NativePressButton } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { StateSign } from "../ui/state-sign";
import { FILL } from "../ui/surface-tokens";
import { openTaskMenu } from "../ui/task-menu";
import { TopBarScroll } from "../ui/top-bar";
import { mentionIcon } from "./ComposerSuggestions";
import { SendButton } from "./ConversationComposer";
import { AssistantReply, OarRecordRow, OutputsSummaryCard } from "./ConversationMessageParts";
import { FileDropOverlay } from "./FileDropOverlay";
import { PendingAttachments, UserBubble } from "./MessageAttachments";
import { ModelPickerControl } from "./ModelPickerControl";
import { TaskAccountLimitNotice, TaskAccountPopover } from "./TaskAccountControls";
import { TaskAutoContinue } from "./TaskAutoContinue";
import { TaskBeforeLog } from "./TaskBeforeLog";
import { signOf } from "./TaskGroup";
import { TraceReconnecting, traceText, WorkTraceDisclosure } from "./WorkTrace";

const HEADER_HEIGHT = 44;
const headerFade = () => `linear-gradient(to bottom, ${token("panel").slice(0, 7)}ff 0px, ${token("panel").slice(0, 7)}ff 30px, ${token("panel").slice(0, 7)}00 ${HEADER_HEIGHT}px)`;

const helperState = (status = "") => traceText().helperStates[status] ?? status;

function TaskThreadHelpersMenu(props: { todoId: string; sessionId: string }) {
  const thread = () => taskThreadOf(props.todoId);
  const sessions = () => childrenOf(props.sessionId, thread().helperSessions);
  const agents = () => thread().nativeAgents;
  return (
    <If when={sessions().length > 0 || agents().length > 0}>
      <Button
        testID="show-helpers"
        style={glassCapsuleStyle}
        class="h-7 px-2.5 flex-row items-center gap-1 hover:bg-foreground/[0.055]"
        onPress={() =>
          openNativeMenu([
            ...sessions().map((h) => ({
              label: h.runtime + " · " + helperState(h.status) + " · " + h.id.slice(-6),
              onSelect: () => void inspectTaskThreadHelper(props.todoId, h),
            })),
            ...agents().map((path) => ({ label: "内置 · " + path.join(" / "), disabled: true })),
          ])
        }
      >
        <Text class="text-[12.5px] font-medium text-muted-foreground">
          {[
            "助手 " + sessions().length,
            ...(agents().length ? ["内置 " + agents().length] : []),
          ].join(" · ")}
        </Text>
      </Button>
    </If>
  );
}

function TaskThreadHelperTrace(props: { todoId: string }) {
  const h = () => taskThreadOf(props.todoId).helperView;
  return (
    <If when={h()}>
      <View class="gap-3 w-full" testID="helper-inspector">
        <Button
          testID="close-helper"
          onPress={() => closeTaskThreadHelper(props.todoId)}
          class="self-start flex-row gap-1 items-center pb-2"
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

function TaskThreadHandoffBanner(props: { todoId: string; todo: () => CairnTodo | undefined }) {
  const thread = () => taskThreadOf(props.todoId);
  const helperOpen = computed(() => Boolean(taskThreadOf(props.todoId).helperView));
  const offlineMachine = () => findOfflineWorkerMachine(props.todo() ?? null, bootstrapData()?.machines ?? []);
  let lastKey = "";

  effect(() => {
    const todo = props.todo();
    const sessionId = !helperOpen() ? (todo?.oarSessionId ?? null) : null;
    const offline = offlineMachine();
    const key = `${sessionId ?? ""}|${offline?.id ?? ""}`;
    if (key === lastKey) return;
    lastKey = key;
    untracked(() => {
      if (sessionId && offline) {
        void loadTaskThreadHandoffTargets(props.todoId, sessionId, offline.id);
      } else {
        resetTaskThreadHandoffState(props.todoId);
      }
    });
  });

  return (
    <If when={offlineMachine()}>
      {(machine) => (
        <View testID="machine-handoff-banner" class="w-full gap-1">
          <EventDivider testID="machine-handoff-divider">
            <Text
              testID="machine-handoff-title"
              class="shrink text-[13px] text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              原执行机「{deviceName(machine())}」已离线
            </Text>
            <If when={thread().handoffTargets.length > 0}>
              <View testID="machine-handoff-targets" class="flex-row flex-wrap items-center gap-0.5">
                <Each of={thread().handoffTargets} key={(target) => target.machineId}>
                  {(target) => (
                    <DividerAction
                      testID={`machine-handoff-target-${target().machineId}`}
                      label={
                        thread().handoffBusyMachineId === target().machineId
                          ? phrase`正在换到 ${target().name}…`
                          : phrase`换到 ${target().name} 继续`
                      }
                      disabled={thread().handoffBusyMachineId !== null}
                      onPress={() => {
                        const sid = props.todo()?.oarSessionId;
                        if (sid) void runTaskThreadMachineHandoff(props.todoId, sid, target());
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
          </EventDivider>
          <If when={thread().handoffTargets.length === 0}>
            <Text class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-muted-foreground">
              {thread().handoffTargetsLoading
                ? "正在查找可用的在线执行机…"
                : "暂无其他可用的在线执行机"}
            </Text>
          </If>
          <If when={thread().handoffError || thread().handoffTargetsError}>
            <Text
              testID="machine-handoff-error"
              class="self-center max-w-[560px] text-center text-[13px] leading-[18px] text-status-error"
            >
              {thread().handoffError || thread().handoffTargetsError}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

export function TaskThreadTab(props: { todoId: string }) {
  const todo = () => activeTodos().find((t) => t.id === props.todoId);
  const thread = () => taskThreadOf(props.todoId);
  const helper = () => thread().helperView;
  const isOar = () => Boolean(todo()?.oarSessionId);
  const running = () => Boolean(todo()?.oarSessionId) && phaseTone(todo()?.phase) === "running";
  const groupedOar = () => groupOarRecords(thread().records, running());
  const unechoedInputs = () =>
    thread().pendingInputs.filter((p) => p.sessionId === todo()?.oarSessionId);
  const hasEarlier = () => (thread().records[0]?.globalSeq ?? 1) > 1;
  const visibleMessages = () => thread().messages.filter((m) => !isPureSystemNoise(m));
  const taskLivePageId = computed(() =>
    newestLivePage(
      isOar()
        ? groupedOar().flatMap((item) => (item.kind === "assistant" ? [item.text] : []))
        : visibleMessages().flatMap((m) => (m.role === "assistant" ? [extractMessageText(visibleReply(m.content))] : [])),
    ),
  );
  const taskRequest = () => (todo()?.spec ?? "").trim();
  const showBeforeLog = () => {
    const t = todo();
    if (!t) return false;
    if (!t.oarSessionId && !t.latestBuildId) return true;
    return (
      isOar() &&
      !helper() &&
      !thread().recordsLoading &&
      !thread().recordsError &&
      groupedOar().length === 0 &&
      unechoedInputs().length === 0 &&
      Boolean(preparingLabel(t.execution?.preparing))
    );
  };

  const taskAccount = computed(() =>
    resolveTaskAccountState({
      session: thread().session,
      todo: todo() ?? null,
      machines: bootstrapData()?.machines ?? [],
      serverHost: serverAccountHost(),
      records: thread().records,
    }),
  );

  const composerHeight = signal(72);
  let scrollRef: ScrollRef | undefined;
  let pinned = true;
  let settling = false;
  let held = false;
  let prevTailCount = 0;
  let prevHelperId: string | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScroll = { y: 0, height: 0 };

  const scope = `todo:${props.todoId}`;
  let sendingWords: string | null = null;
  const draftManager = new ComposerDraftManager({
    storage: Storage,
    transport: () => {
      const host = hostConfig();
      const teamId = bootstrapData()?.teamId;
      if (!host || !teamId) return null;
      return {
        load: (s) => fetchComposerDraft(host, teamId, s),
        save: (s, content) => saveComposerDraft(host, teamId, s, content),
      };
    },
    onDraft: (s, content) => {
      if (s !== scope) return;
      const shown = sendingWords !== null && content === sendingWords ? "" : content;
      if (untracked(composer.text) === shown) return;
      composer.setText(shown);
    },
  });
  cleanup(() => draftManager.dispose());

  const sendDraft = async () => {
    const words = untracked(composer.text);
    if (!untracked(canSend) || untracked(thread).sending) return;
    pinned = true;
    held = false;
    sendingWords = words;
    composer.setText("");
    const ok = await sendTaskThreadMessage(props.todoId, words);
    sendingWords = null;
    if (ok && !untracked(composer.text)) {
      void draftManager.clear(scope);
    } else if (!ok && !untracked(composer.text)) {
      composer.setText(words);
      draftManager.edit(scope, words);
    }
  };

  const composer = createComposerEditor(
    () => void sendDraft(),
    (next) => {
      if (next === "" && sendingWords !== null) return;
      draftManager.edit(scope, next);
    },
    mentionIcon,
  );
  const ownWords = computed(() =>
    wordsSent(
      isOar()
        ? groupedOar().flatMap((item) => (item.kind === "user" ? [item.text] : []))
        : visibleMessages().flatMap((m) => (m.role === "user" ? [extractMessageText(m.content)] : [])),
    ),
  );
  composer.recallFrom(ownWords);

  effect(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    void host;
    void teamId;
    untracked(() => void draftManager.activate(scope));
  });

  const place = createPlaceKeeper({
    at: () => lastScroll.y,
    moveTo: (y) => {
      lastScroll = { ...lastScroll, y };
      scrollRef?.scrollTo({ y, animated: false });
    },
  });
  const onTranscriptScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
    const atEnd = endInView({ offset: y, viewport: e.size.height, content: e.contentSize.height });
    if (atEnd === null) return;
    held = keepsHold(held, { atEnd, moved: y - lastScroll.y });
    const now = { y, height: e.contentSize.height };
    const grew = now.height > lastScroll.height;
    pinned = !held && staysPinned(pinned, atEnd, lastScroll, now);
    lastScroll = now;
    if (!pinned || atEnd) settling = false;
    else if (grew && !settling) scrollRef?.scrollToEnd({ animated: false });
  };

  effect(() => {
    const view = helper();
    if (view?.session.id !== prevHelperId) {
      prevHelperId = view?.session.id;
      prevTailCount = 0;
      pinned = true;
      held = false;
    }
    const count = view
      ? view.records.length
      : thread().records.length + thread().messages.length + unechoedInputs().length;
    if (count === 0) return;
    const isInitial = prevTailCount === 0;
    prevTailCount = count;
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

  cleanup(() => clearTimeout(settleTimer));

  const canSend = () => composer.text().trim().length > 0 || hasReadyAttachment(scope);

  const model = () => (todo() ? taskModelOf(todo()!) : null);
  const pickingModel = signal(false);
  const pickModel = (choice: ModelChoiceView) => {
    const sid = todo()?.oarSessionId;
    if (sid) void chooseTaskModel(sid, choice);
  };
  effect(() => {
    const sid = todo()?.oarSessionId;
    if (sid) untracked(() => void loadTaskModel(sid));
  });
  const dropping = signal(false);
  const inlineImagesAfter = (index: number) => {
    const next = groupedOar()[index + 1];
    if (groupedOar()[index]?.kind !== "work" || next?.kind !== "assistant") return undefined;
    const names = readReply(next.text).parts.flatMap((part) =>
      part.kind === "image" ? [imageFileNameOf(part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label).toLowerCase()] : [],
    );
    return names.length > 0 ? new Set(names) : undefined;
  };
  const tokensBefore = (index: number) => {
    const before = groupedOar()[index - 1];
    return groupedOar()[index]?.kind === "assistant" && before?.kind === "work" ? before.tokenUsage : undefined;
  };

  return (
    <View
      testID={`task-thread-tab-${props.todoId}`}
      class="flex-1"
      onFileDragEnter={() => dropping.set(true)}
      onFileDragLeave={() => dropping.set(false)}
      onFileDrop={(e) => {
        dropping.set(false);
        void uploadDroppedUris(scope, e.uris);
      }}
    >
      <If when={!todo()}>
        <TopBarScroll surface="panel" contentClass="grow px-4 pt-4 pb-6">
          <EmptyState title="找不到这个任务" detail="它可能已被归档或删除。" />
        </TopBarScroll>
      </If>

      <If when={todo()}>
        {(t) => (
          <>
            <TopBarScroll
              testID={`task-thread-scroll-${props.todoId}`}
              surface="panel"
              foot={helper() ? undefined : composerHeight()}
              ref={(ref) => {
                scrollRef = ref;
              }}
              onScroll={onTranscriptScroll}
              onContentHeight={place.measured}
              contentClass="grow px-4 pb-4 gap-4"
              contentStyle={{ paddingTop: helper() ? 4 : HEADER_HEIGHT + 4 }}
            >
              <If when={helper()}>
                <TaskThreadHelperTrace todoId={props.todoId} />
              </If>

              <If when={!helper() && isOar()}>
                <If when={thread().recordsLoading}>
                  <SkeletonMessages label="正在加载任务执行记录" />
                </If>
                <If when={thread().recordsError}>
                  <NoticeCard
                    tone="error"
                    title="任务记录加载失败"
                    detail={thread().recordsError ?? undefined}
                    action={{ testID: "task-thread-retry", label: "重试", onPress: () => void reloadTaskThread(props.todoId) }}
                  />
                </If>
                <If when={hasEarlier()}>
                  <EarlierButton
                    testID="load-earlier-records"
                    label={thread().earlierLoading ? traceText().loadingEarlier : traceText().loadEarlier}
                    disabled={thread().earlierLoading}
                    onPress={() => {
                      pinned = false;
                      settling = false;
                      void place.during(() => loadEarlierTaskThreadRecords(props.todoId));
                    }}
                  />
                </If>
                <Each of={groupedOar()} key={(item) => item.key}>
                  {(item, index) => (
                    <OarRecordRow
                      item={item()}
                      livePageId={taskLivePageId()}
                      dedupImageNames={inlineImagesAfter(index())}
                      tokenUsage={tokensBefore(index())}
                    />
                  )}
                </Each>
                <Each of={unechoedInputs()} key={(p) => p.id}>
                  {(p) => (
                    <View class="items-end">
                      <UserBubble text={p().text} />
                    </View>
                  )}
                </Each>
                <If when={thread().reconnecting}>
                  <TraceReconnecting />
                </If>
                <OutputsSummaryCard items={thread().artifacts} />
                <View class="w-full gap-1.5">
                  <TaskThreadHandoffBanner todoId={props.todoId} todo={todo} />
                  <TaskAccountLimitNotice state={taskAccount} onOpenModelPicker={() => pickingModel.set(true)} />
                  <TaskAutoContinue todo={t()} />
                </View>
              </If>

              <If when={showBeforeLog()}>
                <View testID="task-before-log" class="w-full gap-5">
                  <If when={taskRequest()}>
                    {(request) => (
                      <View class="w-full items-end">
                        <UserBubble text={request()} />
                      </View>
                    )}
                  </If>
                  <TaskBeforeLog todo={t()} />
                </View>
              </If>

              <If when={!helper() && !isOar() && Boolean(t().latestBuildId)}>
                <If when={thread().messagesLoading}>
                  <SkeletonMessages label="正在加载对话记录" />
                </If>
                <If when={thread().messagesError}>
                  <NoticeCard
                    tone="error"
                    title="消息加载失败"
                    detail={thread().messagesError ?? undefined}
                    action={{ testID: "task-thread-retry", label: "重试", onPress: () => void reloadTaskThread(props.todoId) }}
                  />
                </If>
                <Each of={visibleMessages()} key={(m) => m.id}>
                  {(msg) => {
                    const isUser = () => msg().role === "user";
                    const text = () => extractMessageText(isUser() ? msg().content : visibleReply(msg().content));
                    const workSteps = () => extractMessageWorkSteps(msg());
                    return (
                      <View class={isUser() ? "items-end" : "items-start gap-2"}>
                        <If when={isUser()}>
                          <UserBubble text={text()} at={msg().createdAt} findKey={msg().id} />
                        </If>
                        <If when={!isUser() && workSteps().length > 0}>
                          <WorkTraceDisclosure
                            testID="task-thread-work-group"
                            steps={workSteps()}
                            durationMs={messageDuration(msg().content)}
                          />
                        </If>
                        <If when={!isUser() && text().length > 0}>
                          <AssistantReply text={text()} msgId={msg().id} at={msg().createdAt} livePageId={taskLivePageId()} />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </If>

              <View style={{ height: Math.max(0, composerHeight() - 8) }} />
            </TopBarScroll>

            <If when={!helper()}>
              <View testID={`task-thread-header-${props.todoId}`} class="absolute inset-x-0 top-0 flex-row items-center gap-1.5 px-4"
                style={{ height: HEADER_HEIGHT, backgroundImage: headerFade() }}>
                <If when={!showBeforeLog()} else={<View class="flex-1" />}>
                  <NativeTooltip text={taskStanding(t())} placement="bottom" testID="tooltip-task-state">
                    <View
                      testID="task-state"
                      role="image"
                      accessibilityLabel={taskStanding(t())}
                      class="h-6 w-6 shrink-0 items-center justify-center"
                    >
                      <StateSign state={signOf(t()).state} tone={signOf(t()).tone} />
                    </View>
                  </NativeTooltip>
                  <Text class="flex-1 min-w-0 text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {withLatinSpaces(taskStanding(t()))}
                  </Text>
                </If>
                <TaskAccountPopover state={taskAccount} />
                <If when={t().oarSessionId}>
                  {(sid) => <TaskThreadHelpersMenu todoId={props.todoId} sessionId={sid()} />}
                </If>
                <NativePressButton
                  testID="task-thread-menu-btn"
                  accessibilityLabel="任务操作"
                  onPressDown={() => openTaskMenu(t())}
                  class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
                >
                  <Icon name="ellipsis-vertical" size={16} tone="muted" />
                </NativePressButton>
              </View>
            </If>

            <If when={!helper()}>
              <View
                onLayout={(e) => composerHeight.set(e.bounds.size.height)}
                style={{ position: "absolute", bottom: 0, left: 0, right: 0, pointerEvents: "box-none" }}
                class="px-3 pb-3 pt-1"
              >
                <FloatingSurface
                  preset="composer"
                  testID="task-thread-composer-bar"
                  class="pl-1.5 pr-1 pt-1.5 pb-1 gap-1"
                >
                  <If when={attachmentsOf(scope).length > 0}>
                    <PendingAttachments files={attachmentsOf(scope)} />
                  </If>
                  <ComposerEditor
                    testID="task-thread-composer-input"
                    session={composer}
                    placeholder="继续交代这个任务…"
                    onPasteFiles={(paste) => void uploadPastedFiles(scope, paste)}
                    class="mx-2 mt-1"
                  />
                  <View class="flex-row items-center gap-1.5">
                    <NativePressButton
                      testID="task-thread-attach-btn"
                      accessibilityLabel="添加附件"
                      onPressDown={() =>
                        openNativeMenu([
                          { label: "文件", symbol: "doc", onSelect: () => void pickAndUploadFiles(scope) },
                          { label: "图片", symbol: "photo", onSelect: () => void pickAndUploadImages(scope) },
                        ])
                      }
                      class="h-[34px] w-[34px] rounded-full items-center justify-center shrink-0"
                    >
                      <Icon name="plus-20" size={20} tone="fg" />
                    </NativePressButton>
                    <View class="flex-1" />
                    <If when={model()}>
                      {(current) => (
                        <If
                          when={isOar()}
                          else={
                            <Text class="min-w-0 shrink text-[13.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                              {current().label}
                            </Text>
                          }
                        >
                          <ModelPickerControl
                            open={pickingModel()}
                            onOpenChange={(open) => pickingModel.set(open)}
                            selectedProvider={current().provider}
                            selectedModelId={current().modelId}
                            selectedLabel={current().label}
                            selectedEffort={current().thinkingLevel ?? modelMetaOf(current())?.thinkingDefault ?? null}
                            thinkingLevels={modelMetaOf(current())?.thinkingLevels}
                            zoom={appZoom()}
                            popoverTestID="task-model-browser"
                            triggerTestID="task-model-trigger"
                            onChooseModel={(m) =>
                              pickModel({ provider: m.provider, modelId: m.modelId, label: m.label, thinkingLevel: m.thinkingDefault ?? null })
                            }
                            onChooseEffort={(thinkingLevel) => pickModel({ ...current(), thinkingLevel })}
                          />
                        </If>
                      )}
                    </If>
                    <If when={running() && !canSend()}>
                      <Button
                        testID="task-thread-stop-btn"
                        accessibilityLabel="停止任务"
                        onPress={() => void stopTaskThreadRun(props.todoId)}
                        class="h-7 w-7 rounded-full bg-foreground items-center justify-center shrink-0 active:opacity-70"
                      >
                        <View class="h-2.5 w-2.5 rounded-[2px] bg-background" />
                      </Button>
                    </If>
                    <If when={!running() || canSend()}>
                      <SendButton
                        testID="task-thread-send-btn"
                        enabled={canSend()}
                        busy={thread().sending}
                        onPress={() => void sendDraft()}
                      />
                    </If>
                  </View>
                </FloatingSurface>
              </View>
            </If>
          </>
        )}
      </If>
      <FileDropOverlay active={dropping()} />
    </View>
  );
}
