import { colorScheme, cleanup, effect, keymap, Overlay, signal, Text, untracked, View } from "nsh";
import { Button, Command } from "nsh/base";
import type { SearchMessageHit } from "../../../../packages/shared/src/protocol/search";
import { type ListMetrics, wholeRowsHeight } from "../lib/option-list";
import { projectColorValue } from "../lib/project-colors";
import {
  buildSearchItems,
  isActionGroup,
  nextScope,
  SEARCH_SCOPES,
  type SearchItem,
  type SearchScope,
  type SearchTarget,
} from "../lib/search-items";
import {
  catalogLabel,
  activateRightTab,
  activeTaskTodo,
  activeView,
  MAIN_COMPOSER,
  pickAndUploadFiles,
  activeProjects,
  activeTodos,
  createProjectOpen,
  goBack,
  goForward,
  openNewTab,
  restoreRightTab,
  runTodoAction,
  shortcutsOpen,
  toggleRightPanel,
  toggleSidebar,
  openOnboarding,
  isDevelopmentBuild,
  openSettings,
  rightTabs,
  searchOpen,
  selectView,
  setRightTab,
  searchMessages,
  soughtMessage,
  viewOfConversation,
} from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { CairnMark, Icon, projectIconName } from "../ui/icons";
import { copyThreadLink, openTask, renameCurrentTask, stepTask } from "../ui/task-menu";
import { openFind } from "./ConversationFind";
import { openModelPicker, toggleVoiceInput } from "./ComposerDesk";
import { copyConversation, copyLatestReply } from "./ConversationPane";
import { OptionContent, OptionDetail, OptionHeading, SegmentButton } from "../ui/option-row";
import { KeyCap } from "../ui/key-cap";
import { StatusDot } from "../ui/primitives";
import { OPTION_ROW } from "../ui/surface-tokens";
import { withLatinSpaces } from "../lib/task-standing";

const PANEL_WIDTH = 500;
const LIST_MAX_HEIGHT = 304;
const LIST_METRICS: ListMetrics = {
  row: OPTION_ROW.heightPx,
  divider: OPTION_ROW.dividerPx,
  pad: 8,
  heading: (group) => (isActionGroup(group) ? 0 : OPTION_ROW.headingPx),
};
const TOP_PX = 110;
const TYPING_PAUSE_MS = 180;

function onCurrentTask(action: "stop-and-done" | "archive") {
  const todo = activeTaskTodo();
  if (todo) void runTodoAction(todo.id, action);
}

const ACTIONS: Record<string, () => void> = {
  "copy-reply": () => copyLatestReply(),
  "copy-link": () => copyThreadLink(activeView()),
  "copy-conversation": () => copyConversation(),
  "add-files": () => void pickAndUploadFiles(MAIN_COMPOSER),
  rename: () => renameCurrentTask(),
  model: () => openModelPicker(),
  voice: () => toggleVoiceInput(),
  "mark-done": () => onCurrentTask("stop-and-done"),
  archive: () => onCurrentTask("archive"),
  "new-project": () => createProjectOpen.set(true),
  "new-tab": () => openNewTab(),
  "restore-tab": () => restoreRightTab(),
  "toggle-sidebar": () => toggleSidebar(),
  "toggle-panel": () => toggleRightPanel(),
  "previous-task": () => stepTask(-1),
  "next-task": () => stepTask(1),
  back: () => goBack(),
  forward: () => goForward(),
  tasks: () => setRightTab("tasks"),
  outputs: () => setRightTab("outputs"),
  shortcuts: () => shortcutsOpen.set(true),
  find: () => openFind(),
  usage: () => openSettings("usage"),
  terminal: () => setRightTab("terminal"),
  computers: () => setRightTab("computers"),
  memory: () => setRightTab("memory"),
  settings: () => openSettings("account"),
  "git-settings": () => openSettings("git"),
  onboarding: () => {
    if (isDevelopmentBuild()) openOnboarding();
  },
};

const keysOf = (label: string) => label.match(/[⌃⌥⇧⌘]|[^⌃⌥⇧⌘]+/g) ?? [];

function openTarget(target: SearchTarget, onNewConversation: () => void) {
  switch (target.kind) {
    case "coordinator":
      return selectView({ kind: "coordinator" });
    case "project":
      return selectView({ kind: "project", projectId: target.projectId });
    case "task": {
      const todo = activeTodos().find((t) => t.id === target.todoId);
      return openTask(todo ?? { id: target.todoId, title: target.todoId, projectId: target.projectId });
    }
    case "message": {
      const view = viewOfConversation(target.threadId);
      if (!view) return;
      selectView(view);
      return soughtMessage.set({ threadId: target.threadId, messageId: target.messageId, query: target.query });
    }
    case "tab":
      return activateRightTab(target.tabId);
    case "action":
      return target.actionId === "new" ? onNewConversation() : ACTIONS[target.actionId]?.();
  }
}

function SearchIcon(props: { item: SearchItem | undefined }) {
  const name = () => props.item?.icon ?? "search";
  const dark = () => colorScheme() === "dark";
  return (
    <>
      <If when={props.item?.tone}>{(tone) => <StatusDot tone={tone()} size={7} />}</If>
      <If when={!props.item?.tone && name() === "cairn"}>
        <CairnMark size={OPTION_ROW.iconPx} tone="fg" />
      </If>
      <If when={!props.item?.tone && name() !== "cairn" && props.item?.target.kind === "project"}>
        <Icon
          name={projectIconName(props.item?.projectIcon ?? props.item?.icon, props.item?.label)}
          size={OPTION_ROW.iconPx}
          tone="fg"
          color={projectColorValue(props.item?.projectColor ?? null, dark())}
        />
      </If>
      <If when={!props.item?.tone && name() !== "cairn" && props.item?.target.kind !== "project"}>
        <Icon name={name()} size={OPTION_ROW.iconPx} tone="fg" />
      </If>
    </>
  );
}

function SearchTrailing(props: { item: SearchItem | undefined; shortcutLabel?: string | null }) {
  const dark = () => colorScheme() === "dark";
  const isTask = () => props.item?.target.kind === "task";
  return (
    <>
      <If when={props.shortcutLabel}>
        <View class="shrink-0 flex-row gap-1">
          <Each of={keysOf(props.shortcutLabel ?? "")} key={(k) => k}>{(k) => <KeyCap label={k()} />}</Each>
        </View>
      </If>
      <If when={!props.shortcutLabel}>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={isTask() && props.item?.projectIcon}>
            <Icon
              name={projectIconName(props.item?.projectIcon, props.item?.detail)}
              size={12}
              tone="muted"
              color={projectColorValue(props.item?.projectColor ?? null, dark())}
            />
          </If>
          <If when={props.item?.detail}>
            <OptionDetail text={props.item?.detail ?? ""} />
          </If>
          <If when={props.item?.model}>
            {(model) => (
              <View class="rounded-[5px] bg-foreground/[0.06] px-1.5 py-[1px]" style={{ borderCurve: "continuous" }}>
                <Text class="text-[11px] leading-[15px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {catalogLabel("", model())}
                </Text>
              </View>
            )}
          </If>
        </View>
      </If>
    </>
  );
}

function SearchPanel(props: { onNewConversation: () => void }) {
  const query = signal("");
  const scope = signal<SearchScope>(searchOpen() === "tasks" ? "tasks" : "all");
  const tabsOnly = () => searchOpen() === "tabs";
  const close = () => searchOpen.set(false);

  effect(() => {
    if (tabsOnly()) return;
    cleanup(
      keymap.bind(
        {
          tab: () => scope.update((s) => nextScope(s, 1)),
          "shift+tab": () => scope.update((s) => nextScope(s, -1)),
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  const found = signal<{ query: string; messages: readonly SearchMessageHit[] }>({ query: "", messages: [] });
  const messagesState = signal<"idle" | "searching" | "failed">("idle");
  const wantsMessages = () => !tabsOnly() && (scope() === "all" || scope() === "messages");
  effect(() => {
    const words = query().trim();
    if (!words || !wantsMessages()) {
      messagesState.set("idle");
      return;
    }
    if (untracked(found).query === words) return;
    messagesState.set("searching");
    let current = true;
    const timer = setTimeout(() => {
      searchMessages(words).then(
        (messages) => {
          if (!current) return;
          found.set({ query: words, messages });
          messagesState.set("idle");
        },
        () => {
          if (current) messagesState.set("failed");
        },
      );
    }, TYPING_PAUSE_MS);
    cleanup(() => {
      current = false;
      clearTimeout(timer);
    });
  });
  const nothing = () => {
    if (messagesState() === "searching") return "正在搜索消息…";
    if (messagesState() === "failed") return "消息搜索失败，请重试";
    return scope() === "messages" && !query().trim() ? "输入文字，搜索所有对话里的消息" : "没有匹配的结果";
  };

  const items = (): SearchItem[] =>
    tabsOnly()
        ? rightTabs().map((tab, i) => ({
            id: tab.id,
            label: tab.kind === "task-thread" && tab.todoId ? (activeTodos().find((t) => t.id === tab.todoId)?.title ?? tab.title) : tab.title,
            group: "右侧标签页",
            detail: String(i + 1),
            icon: tab.kind === "task-thread" ? "message" : "layers",
            keywords: [`标签页 ${i + 1}`],
            target: { kind: "tab", tabId: tab.id },
          }))
        : buildSearchItems({
            todos: activeTodos(),
            projects: activeProjects(),
            scope: scope(),
            searching: query().trim().length > 0,
            inTask: Boolean(activeTaskTodo()),
            includeDevActions: isDevelopmentBuild(),
            found: found(),
          });

  const listHeight = () => (query().trim() ? LIST_MAX_HEIGHT : wholeRowsHeight(items(), LIST_MAX_HEIGHT, LIST_METRICS) || LIST_MAX_HEIGHT);

  const itemOf = (id: string) => items().find((i) => i.id === id);

  return (
    <Command
      testID="search-palette"
      autoFocus
      items={items().map(({ id, label, group, keywords, shortcut }) => ({ id, label, group, keywords, shortcut }))}
      query={query()}
      onQueryChange={(e) => query.set(e.query)}
      onCancel={close}
      onSelect={({ id }) => {
        const chosen = itemOf(id);
        close();
        if (chosen) openTarget(chosen.target, props.onNewConversation);
      }}
      placeholder={tabsOnly() ? "搜索右侧标签页…" : "搜索任务、项目、消息或操作…"}
      accessibilityLabel="搜索结果"
      searchAccessibilityLabel="搜索内容"
      separator={!query().trim()}
      separatorClass={OPTION_ROW.divider}
      searchBarClass="flex-row flex-wrap items-center"
      searchClass="h-10 basis-full border-b-[0.5px] border-foreground/[0.08] px-4 text-[14px] text-foreground"
      listClass="p-2"
      listStyle={{ maxHeight: listHeight() }}
      itemClass={`${OPTION_ROW.shape} focus:bg-foreground/[0.1]`}
      itemStyle={{ borderCurve: "continuous" }}
      renderGroup={(g) => (
        <If when={!isActionGroup(g.heading)}>
          <OptionHeading label={g.heading} />
        </If>
      )}
      renderItem={(entry) => (
        <OptionContent
          icon={<SearchIcon item={itemOf(entry.id)} />}
          label={withLatinSpaces(entry.label)}
          trailing={<SearchTrailing item={itemOf(entry.id)} shortcutLabel={entry.shortcutLabel} />}
        />
      )}
      empty={<Text class="py-8 text-center text-[13px] text-muted-foreground">{nothing()}</Text>}
      searchSuffix={
        <If when={!tabsOnly()}>
          <View testID="search-palette-scopes" class="basis-full flex-row items-center gap-0.5 px-2 pt-2">
            <Each of={SEARCH_SCOPES} key={(s) => s.id}>
              {(s) => (
                <SegmentButton
                  testID={`search-scope-${s().id}`}
                  label={s().label}
                  selected={scope() === s().id}
                  onPressDown={() => scope.set(s().id)}
                />
              )}
            </Each>
          </View>
        </If>
      }
    />
  );
}

export function SearchPalette(props: { onNewConversation: () => void }) {
  const close = () => searchOpen.set(false);
  return (
    <If when={searchOpen() !== false}>
      <Overlay style={{ top: 0, left: 0, right: 0, bottom: 0 }}>
        <Button
          testID="search-palette-backdrop"
          accessibilityLabel="关闭搜索"
          onPressDown={close}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
        <View class="flex-1 items-center" style={{ paddingTop: TOP_PX, pointerEvents: "box-none" }}>
          <FloatingSurface preset="palette" testID="search-palette-overlay" width={PANEL_WIDTH}>
            <SearchPanel onNewConversation={props.onNewConversation} />
          </FloatingSurface>
        </View>
      </Overlay>
    </If>
  );
}
