import { computed, effect, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { deviceName, extractMessageText, isPureSystemNoise, phaseTone } from "../lib/format";
import { findOfflineWorkerMachine } from "../lib/machine-handoff";
import { imageFileNameOf, LOCAL_IMAGE, newestLivePage, readReply, wordsSent } from "../lib/message-attachments";
import { phrase } from "../lib/phrase";
import { preparingLabel } from "../lib/task-standing";
import { checkoutBranch, groupOarRecords, visibleReply } from "../lib/work-trace";
import {
  activeTodos,
  appZoom,
  bootstrapData,
  chooseTaskModel,
  closeTaskThreadHelper,
  loadEarlierTaskThreadRecords,
  loadTaskModel,
  loadTaskThreadHandoffTargets,
  type ModelChoiceView,
  modelMetaOf,
  queuedTaskInputs,
  reloadTaskThread,
  resetTaskThreadHandoffState,
  runTaskThreadMachineHandoff,
  sendQueuedTaskInputNow,
  sendTaskThreadMessage,
  sentTaskInputs,
  stopTaskThreadRun,
  taskAccountOf,
  taskModelOf,
  taskThreadOf,
} from "../store/app-store";
import { EarlierButton } from "../ui/earlier-button";
import { DividerAction, EventDivider } from "../ui/event-divider";
import { createFollow } from "../ui/follow-latest";
import { Icon } from "../ui/icons";
import { SkeletonMessages } from "../ui/loading";
import { NoticeCard } from "../ui/notice-card";
import { EmptyState } from "../ui/search-field";
import { TopBarScroll } from "../ui/top-bar";
import { type ComposerDesk, createComposerDesk } from "./ComposerDesk";
import { ConversationMessage, OarRecordRow, OutputCards, QueuedMessages } from "./ConversationMessageParts";
import { ConversationView } from "./ConversationView";
import { UserBubble } from "./MessageAttachments";
import { ModelPickerControl } from "./ModelPickerControl";
import { TaskAccountLimitNotice } from "./TaskAccountLimitNotice";
import { TaskAutoContinue } from "./TaskAutoContinue";
import { TaskBeforeLog } from "./TaskBeforeLog";
import { CheckoutRow, TaskOrigin } from "./TaskOrigin";
import { helperState, TraceReconnecting, traceText } from "./WorkTrace";
import { isSpokenId, spokenAnswers } from "../lib/spoken-message";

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
          <Text class="text-read text-muted-foreground">
            {traceText().helperBack}　/　{traceText().helper} · {h()?.session.runtime} · {helperState(h()?.session.status)}
          </Text>
        </Button>
        <If when={h()?.error}>
          <Text class="text-read text-status-error">{h()?.error}</Text>
        </If>
        <If when={h()?.loading}>
          <SkeletonMessages label="正在读取助手会话" />
        </If>
        <If when={!h()?.loading && !h()?.error && !h()?.records.length}>
          <Text class="text-read text-muted-foreground">暂无执行记录</Text>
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
              class="shrink text-body text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              原来的电脑「{deviceName(machine())}」已离线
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
            <Text class="self-center max-w-[560px] text-center text-body leading-[18px] text-muted-foreground">
              {thread().handoffTargetsLoading
                ? "正在查找可用的在线电脑…"
                : "暂无其他可用的在线电脑"}
            </Text>
          </If>
          <If when={thread().handoffError || thread().handoffTargetsError}>
            <Text
              testID="machine-handoff-error"
              class="self-center max-w-[560px] text-center text-body leading-[18px] text-status-error"
            >
              {thread().handoffError || thread().handoffTargetsError}
            </Text>
          </If>
        </View>
      )}
    </If>
  );
}

function TaskModel(props: { todo: CairnTodo; desk: ComposerDesk }) {
  const model = () => taskModelOf(props.todo);
  effect(() => {
    const sid = props.todo.oarSessionId;
    if (sid) untracked(() => void loadTaskModel(sid));
  });
  const pick = (choice: ModelChoiceView) => {
    const sid = props.todo.oarSessionId;
    if (sid) void chooseTaskModel(sid, choice);
  };
  return (
    <If when={model()}>
      {(current) => (
        <If
          when={props.todo.oarSessionId}
          else={
            <Text class="min-w-0 shrink pr-1.5 text-body text-muted-foreground" style={{ numberOfLines: 1 }}>
              {current().label}
            </Text>
          }
        >
          <ModelPickerControl
            open={props.desk.pickingModel()}
            onOpenChange={(open) => props.desk.pickingModel.set(open)}
            selectedProvider={current().provider}
            selectedModelId={current().modelId}
            selectedLabel={current().label}
            selectedEffort={current().thinkingLevel ?? modelMetaOf(current())?.thinkingDefault ?? null}
            thinkingLevels={modelMetaOf(current())?.thinkingLevels}
            zoom={appZoom()}
            popoverTestID="task-model-browser"
            triggerTestID="task-model-trigger"
            onChooseModel={(m) => pick({ provider: m.provider, modelId: m.modelId, label: m.label, thinkingLevel: m.thinkingDefault ?? null })}
            onChooseEffort={(thinkingLevel) => pick({ ...current(), thinkingLevel })}
          />
        </If>
      )}
    </If>
  );
}

function TaskRecords(props: { todo: CairnTodo; desk: ComposerDesk; onEarlier: () => void }) {
  const todoId = props.todo.id;
  const thread = () => taskThreadOf(todoId);
  const rows = computed(() => groupOarRecords(thread().records, phaseTone(props.todo.phase) === "running"));
  const opening = () => ((thread().records[0]?.globalSeq ?? 1) > 1 ? undefined : rows().find((row) => row.kind === "user")?.key);
  const answers = computed(() => spokenAnswers(rows(), (row) => ({ id: row.key, from: row.kind === "user" || row.kind === "assistant" ? row.kind : null, spoken: row.spoken })));
  const livePage = computed(() => newestLivePage(rows().flatMap((row) => (row.kind === "assistant" ? [row.text] : []))));
  const inlineImagesAfter = (index: number) => {
    const next = rows()[index + 1];
    if (rows()[index]?.kind !== "work" || next?.kind !== "assistant") return undefined;
    const names = readReply(next.text).parts.flatMap((part) =>
      part.kind === "image" ? [imageFileNameOf(part.attachmentId.startsWith(LOCAL_IMAGE) ? part.attachmentId : part.label).toLowerCase()] : [],
    );
    return names.length > 0 ? new Set(names) : undefined;
  };
  const tokensBefore = (index: number) => {
    const before = rows()[index - 1];
    return rows()[index]?.kind === "assistant" && before?.kind === "work" ? before.tokenUsage : undefined;
  };
  return (
    <>
      <If when={thread().recordsLoading}>
        <SkeletonMessages label="正在加载任务执行记录" />
      </If>
      <If when={thread().recordsError}>
        <NoticeCard
          tone="error"
          title="任务记录加载失败"
          detail={thread().recordsError ?? undefined}
          action={{ testID: "task-thread-retry", label: "重试", onPress: () => void reloadTaskThread(todoId) }}
        />
      </If>
      <If when={(thread().records[0]?.globalSeq ?? 1) > 1}>
        <EarlierButton
          testID="load-earlier-records"
          label={thread().earlierLoading ? traceText().loadingEarlier : traceText().loadEarlier}
          disabled={thread().earlierLoading}
          onPress={props.onEarlier}
        />
      </If>
      <Each of={rows()} key={(row) => row.key}>
        {(row, index) => (
          <>
            <OarRecordRow
              item={row()}
              origin={<If when={row().key === opening()}><TaskOrigin todo={props.todo} /></If>}
              livePageId={livePage()}
              dedupImageNames={inlineImagesAfter(index())}
              tokenUsage={tokensBefore(index())}
              spoken={answers().has(row().key)}
            />
            <If when={row().key === opening() ? checkoutBranch(thread().records) : ""}>{(branch) => <CheckoutRow branch={branch()} />}</If>
          </>
        )}
      </Each>
      <Each of={sentTaskInputs(todoId)} key={(input) => input.id}>
        {(input) => (
          <View class="items-end">
            <UserBubble text={input().text} spoken={isSpokenId(input().id)} />
          </View>
        )}
      </Each>
      <If when={thread().reconnecting}>
        <TraceReconnecting />
      </If>
      <OutputCards items={thread().artifacts} />
      <View class="w-full gap-1.5">
        <TaskThreadHandoffBanner todoId={todoId} todo={() => props.todo} />
        <TaskAccountLimitNotice state={() => taskAccountOf(props.todo)} onOpenModelPicker={() => props.desk.pickingModel.set(true)} />
        <TaskAutoContinue todo={props.todo} />
      </View>
      <QueuedMessages
        messages={queuedTaskInputs(todoId).map((input) => ({
          ...input,
          spoken: isSpokenId(input.id),
          sendNow: () => sendQueuedTaskInputNow(todoId, input),
        }))}
      />
    </>
  );
}

function BuildMessages(props: { todo: CairnTodo; desk: ComposerDesk }) {
  const thread = () => taskThreadOf(props.todo.id);
  const shown = () => thread().messages.filter((m) => !isPureSystemNoise(m));
  const livePage = computed(() =>
    newestLivePage(shown().flatMap((m) => (m.role === "assistant" ? [extractMessageText(visibleReply(m.content))] : []))),
  );
  return (
    <>
      <If when={thread().messagesLoading}>
        <SkeletonMessages label="正在加载对话记录" />
      </If>
      <If when={thread().messagesError}>
        <NoticeCard
          tone="error"
          title="消息加载失败"
          detail={thread().messagesError ?? undefined}
          action={{ testID: "task-thread-retry", label: "重试", onPress: () => void reloadTaskThread(props.todo.id) }}
        />
      </If>
      <Each of={shown()} key={(m) => m.id}>
        {(message) => (
          <ConversationMessage message={message()} latest={false} livePageId={livePage()} onSwapModel={() => props.desk.pickingModel.set(true)} />
        )}
      </Each>
    </>
  );
}

export function TaskThreadTab(props: { todoId: string }) {
  const todoId = props.todoId;
  const todo = () => activeTodos().find((t) => t.id === todoId);
  const thread = () => taskThreadOf(todoId);
  const helper = () => thread().helperView;
  const isOar = () => Boolean(todo()?.oarSessionId);
  const running = () => isOar() && phaseTone(todo()?.phase) === "running";
  const rowCount = () =>
    helper() ? helper()!.records.length : thread().records.length + thread().messages.length + thread().pendingInputs.length + queuedTaskInputs(todoId).length;
  const follow = createFollow({ page: () => `task ${helper()?.session.id ?? ""}`, rows: rowCount, streaming: () => 0, running });

  const showBeforeLog = () => {
    const t = todo();
    if (!t) return false;
    if (!t.oarSessionId && !t.latestBuildId) return true;
    return (
      isOar() &&
      !thread().recordsLoading &&
      !thread().recordsError &&
      thread().records.length === 0 &&
      thread().pendingInputs.length === 0 &&
      Boolean(preparingLabel(t.execution?.preparing))
    );
  };

  const desk = createComposerDesk({
    prefix: "task-thread-",
    files: `todo:${todoId}`,
    draftScope: () => `todo:${todoId}`,
    running,
    sending: () => thread().sending,
    send: (text, arrival, spoken) => sendTaskThreadMessage(todoId, text, arrival, spoken),
    stop: async () => {
      const waiting = queuedTaskInputs(todoId);
      if (await stopTaskThreadRun(todoId)) for (const input of waiting.reverse()) desk.takeBack(input.text);
    },
    said: computed(() =>
      wordsSent(
        isOar()
          ? groupOarRecords(thread().records).flatMap((row) => (row.kind === "user" ? [row.text] : []))
          : thread().messages.flatMap((m) => (m.role === "user" && !isPureSystemNoise(m) ? [extractMessageText(m.content)] : [])),
      ),
    ),
    reply: () => {
      const last = isOar()
        ? groupOarRecords(thread().records).flatMap((row) => (row.kind === "assistant" ? [{ id: row.key, text: row.text }] : [])).at(-1)
        : thread().messages.flatMap((m) => (m.role === "assistant" ? [{ id: m.id, text: extractMessageText(visibleReply(m.content)) }] : [])).at(-1);
      return last?.text.trim() ? last : null;
    },
    onSend: follow.pin,
  });

  return (
    <If
      when={todo()}
      else={
        <TopBarScroll surface="panel" contentClass="grow px-4 pt-4 pb-6">
          <EmptyState title="找不到这个任务" detail="它可能已被归档或删除。" />
        </TopBarScroll>
      }
    >
      {(t) => (
        <ConversationView
          testID={`task-thread-tab-${todoId}`}
          scrollTestID={`task-thread-scroll-${todoId}`}
          desk={desk}
          follow={follow}
          surface="panel"
          reading={helper() !== null}
          placeholder={{ wide: "继续交代这个任务，@ 提及工具或 / 输入命令…", narrow: "继续交代这个任务…" }}
          modelPicker={<TaskModel todo={t()} desk={desk} />}
        >
          <If when={helper()}>
            <TaskThreadHelperTrace todoId={todoId} />
          </If>
          <If when={!helper() && isOar()}>
            <TaskRecords todo={t()} desk={desk} onEarlier={() => void follow.keepPlace(() => loadEarlierTaskThreadRecords(todoId))} />
          </If>
          <If when={!helper() && showBeforeLog()}>
            <View testID="task-before-log" class="w-full gap-5">
              <If when={(t().spec ?? "").trim()}>
                {(request) => (
                  <View class="w-full items-end">
                    <UserBubble text={request()} />
                  </View>
                )}
              </If>
              <View class="self-end pr-1.5">
                <TaskOrigin todo={t()} />
              </View>
              <TaskBeforeLog todo={t()} />
            </View>
          </If>
          <If when={!helper() && !isOar() && Boolean(t().latestBuildId)}>
            <BuildMessages todo={t()} desk={desk} />
          </If>
        </ConversationView>
      )}
    </If>
  );
}
