import { cleanup, effect, keymap, Overlay, signal, Text, View } from "nsh";
import { Button, Command } from "nsh/base";
import { type ListMetrics, wholeRowsHeight } from "../lib/option-list";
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
  activateRightTab,
  activeView,
  pickAndUploadFiles,
  activeProjects,
  activeTodos,
  createProjectOpen,
  currentTodo,
  goBack,
  goForward,
  openNewTab,
  restoreRightTab,
  runTodoAction,
  shortcutsOpen,
  toggleRightPanel,
  toggleSidebar,
  openOnboarding,
  openSettings,
  rightTabs,
  searchOpen,
  selectView,
  setRightTab,
} from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { CairnMark, Icon } from "../ui/icons";
import { copyThreadLink, renameCurrentTask, stepTask } from "../ui/task-menu";
import { openFind } from "./ConversationFind";
import { copyConversation, copyLatestReply, modelPickerOpen, toggleVoiceInput } from "./ConversationPane";
import { OptionContent, OptionDetail, OptionHeading, SegmentButton } from "../ui/option-row";
import { KeyCap, StatusDot } from "../ui/primitives";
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

function onCurrentTask(action: "stop-and-done" | "archive") {
  const todo = currentTodo();
  if (todo) void runTodoAction(todo.id, action);
}

const ACTIONS: Record<string, () => void> = {
  "copy-reply": () => copyLatestReply(),
  "copy-link": () => copyThreadLink(activeView()),
  "copy-conversation": () => copyConversation(),
  "add-files": () => void pickAndUploadFiles(),
  rename: () => renameCurrentTask(),
  model: () => modelPickerOpen.set(true),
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
  onboarding: () => openOnboarding(),
};

const keysOf = (label: string) => label.match(/[⌃⌥⇧⌘]|[^⌃⌥⇧⌘]+/g) ?? [];

function openTarget(target: SearchTarget, onNewConversation: () => void) {
  switch (target.kind) {
    case "coordinator":
      return selectView({ kind: "coordinator" });
    case "project":
      return selectView({ kind: "project", projectId: target.projectId });
    case "task":
      return selectView({ kind: "worker", todoId: target.todoId, projectId: target.projectId });
    case "tab":
      return activateRightTab(target.tabId);
    case "action":
      return target.actionId === "new" ? onNewConversation() : ACTIONS[target.actionId]?.();
  }
}

function SearchIcon(props: { item: SearchItem | undefined }) {
  const name = () => props.item?.icon ?? "search";
  return (
    <>
      <If when={props.item?.tone}>{(tone) => <StatusDot tone={tone()} size={7} />}</If>
      <If when={!props.item?.tone && name() === "cairn"}>
        <CairnMark size={OPTION_ROW.iconPx} tone="fg" />
      </If>
      <If when={!props.item?.tone && name() !== "cairn"}>
        <Icon name={name()} size={OPTION_ROW.iconPx} tone="fg" />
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

  const items = (): SearchItem[] =>
    tabsOnly()
      ? rightTabs().map((tab, i) => ({
          id: tab.id,
          label: tab.title,
          group: "右侧标签页",
          detail: String(i + 1),
          icon: "layers",
          keywords: [`标签页 ${i + 1}`],
          target: { kind: "tab", tabId: tab.id },
        }))
      : buildSearchItems({
          todos: activeTodos(),
          projects: activeProjects(),
          scope: scope(),
          searching: query().trim().length > 0,
          inTask: activeView().kind === "worker",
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
      placeholder={tabsOnly() ? "搜索右侧标签页…" : "搜索任务、项目或操作…"}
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
          trailing={
            entry.shortcutLabel ? (
              <View class="shrink-0 flex-row gap-1">
                <Each of={keysOf(entry.shortcutLabel)} key={(k) => k}>{(k) => <KeyCap label={k()} />}</Each>
              </View>
            ) : (
              <OptionDetail text={itemOf(entry.id)?.detail ?? ""} />
            )
          }
        />
      )}
      empty={<Text class="py-8 text-center text-[13px] text-muted-foreground">没有匹配的结果</Text>}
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
