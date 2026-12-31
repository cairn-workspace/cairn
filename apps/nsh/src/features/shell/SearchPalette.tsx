import { phoneNav } from "../../lib/phone-nav";
import { barTop, isPhone } from "../../lib/phone";
import { cleanup, effect, keymap, Overlay, signal, Text, View, windowSize } from "nsh";
import { t } from "../../i18n";
import { Button, Command } from "nsh/base";
import { type ListMetrics, wholeRowsHeight } from "../../lib/option-list";
import type { SearchMessageHit } from "../../../../../packages/shared/src/protocol/search";
import { searchWorkspace } from "../../api/projects-and-conversations";
import { openCairnDocs } from "../../lib/docs-links";
import { requestMessageJump } from "../../lib/message-jump";
import {
  buildSearchItems,
  isActionGroup,
  nextScope,
  SEARCH_SCOPES,
  type SearchItem,
  type SearchScope,
  type SearchTarget,
} from "../../lib/search-items";
import {
  activateRightTab,
  activeTaskTodo,
  activeView,
  pickAndUploadFiles,
  activeProjects,
  activeTodos,
  allTodos,
  createProjectOpen,
  goBack,
  goForward,
  openNewTab,
  restoreRightTab,
  runTodoAction,
  shortcutsOpen,
  rightTabTitle,
  traceLocale,
  toggleRightPanel,
  toggleSidebar,
  openOnboarding,
  isDevelopmentBuild,
  openSettings,
  rightTabs,
  searchOpen,
  selectView,
  hostConfig,
  setRightTab,
  viewKeyOf,
} from "../../store/app-store";
import { FloatingSurface } from "../../ui/floating-primitives";
import { CairnMark, Icon, ProjectMark } from "../../ui/icons";
import { copyThreadLink, openTask, renameCurrentTask, stepTask } from "../../ui/task-menu";
import { openFind } from "../conversation/ConversationFind";
import { copyConversation, copyLatestReply, modelPickerOpen, toggleVoiceInput } from "../conversation/ConversationPane";
import { OptionContent, OptionDetail, OptionHeading, SegmentedControl } from "../../ui/option-row";
import { KeyCaps } from "../../ui/key-cap";
import { TaskSign } from "../../ui/state-sign";
import { OPTION_ROW } from "../../ui/surface-tokens";
import { withLatinSpaces } from "../../lib/task-standing";

const PANEL_WIDTH = 500;
const panelWidth = () => (isPhone ? Math.min(PANEL_WIDTH, windowSize().width - 24) : PANEL_WIDTH);
const LIST_MAX_HEIGHT = 304;
const LIST_METRICS: ListMetrics = {
  row: OPTION_ROW.heightPx,
  divider: OPTION_ROW.dividerPx,
  pad: 8,
  heading: (group) => (isActionGroup(group) ? 0 : OPTION_ROW.headingPx),
};
const TOP_PX = 110;

function onCurrentTask(action: "stop-and-done" | "archive") {
  const todo = activeTaskTodo();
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
  docs: () => void openCairnDocs(traceLocale()),
  shortcuts: () => shortcutsOpen.set(true),
  find: () => openFind(),
  usage: () => openSettings("usage"),
  terminal: () => setRightTab("terminal"),
  computers: () => setRightTab("computers"),
  memory: () => setRightTab("memory"),
  settings: () => openSettings(),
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
      const todo = allTodos().find((t) => t.id === target.todoId);
      return openTask(todo ?? { id: target.todoId, title: target.todoId, projectId: target.projectId });
    }
    case "tab":
      return activateRightTab(target.tabId);
    case "message": {
      const view = target.projectId
        ? ({ kind: "project", projectId: target.projectId } as const)
        : ({ kind: "coordinator" } as const);
      requestMessageJump({ viewKey: viewKeyOf(view), messageId: target.messageId, query: target.query });
      return selectView(view);
    }
    case "action":
      return target.actionId === "new" ? onNewConversation() : ACTIONS[target.actionId]?.();
  }
}

function SearchIcon(props: { item: SearchItem | undefined }) {
  const name = () => props.item?.icon ?? "search";
  return (
    <>
      <If when={props.item?.todo}>{(todo) => <TaskSign todo={todo()} />}</If>
      <If when={!props.item?.todo && name() === "cairn"}>
        <CairnMark size={OPTION_ROW.iconPx} tone="fg" />
      </If>
      <If when={!props.item?.todo && name() !== "cairn" && props.item?.target.kind === "project"}>
        <ProjectMark project={{ icon: props.item?.projectIcon ?? props.item?.icon, name: props.item?.label, color: props.item?.projectColor }} size={OPTION_ROW.iconPx} />
      </If>
      <If when={!props.item?.todo && name() !== "cairn" && props.item?.target.kind !== "project"}>
        <Icon name={name()} size={OPTION_ROW.iconPx} tone="fg" />
      </If>
    </>
  );
}

function SearchTrailing(props: { item: SearchItem | undefined; shortcutLabel?: string | null }) {
  const isTask = () => props.item?.target.kind === "task" || props.item?.target.kind === "message";
  return (
    <>
      <If when={props.shortcutLabel}>{(label) => <KeyCaps keys={keysOf(label())} />}</If>
      <If when={!props.shortcutLabel}>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={isTask() && props.item?.projectIcon}>
            <ProjectMark project={{ icon: props.item?.projectIcon, name: props.item?.detail, color: props.item?.projectColor }} size={12} tone="muted" />
          </If>
          <If when={props.item?.detail}>
            <OptionDetail text={props.item?.detail ?? ""} />
          </If>
          <If when={props.item?.model}>
            {(model) => (
              <View class="rounded-[5px] bg-foreground/[0.06] px-1.5 py-[1px]" style={{ borderCurve: "continuous" }}>
                <Text class="text-[11px] leading-[15px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {model()}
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
  const messageHits = signal<SearchMessageHit[]>([]);
  let searchSeq = 0;
  const tabsOnly = () => searchOpen() === "tabs";
  const close = () => searchOpen.set(false);

  effect(() => {
    const q = query().trim();
    const host = hostConfig();
    if (tabsOnly() || scope() !== "all" || !q || !host) {
      searchSeq += 1;
      messageHits.set([]);
      return;
    }
    const seq = ++searchSeq;
    const timer = setTimeout(() => {
      void searchWorkspace(host, q)
        .then((res) => {
          if (seq === searchSeq) messageHits.set(Array.isArray(res.messages) ? res.messages : []);
        })
        .catch(() => {
          if (seq === searchSeq) messageHits.set([]);
        });
    }, 100);
    cleanup(() => clearTimeout(timer));
  });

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
            label: tab.kind === "task-thread" && tab.todoId ? (allTodos().find((t) => t.id === tab.todoId)?.title ?? tab.title) : rightTabTitle(tab),
            group: t("searchPalette.rightTabs"),
            detail: String(i + 1),
            icon: tab.kind === "task-thread" ? "message" : "layers",
            keywords: [t("searchPalette.tabKeyword", { index: i + 1 })],
            target: { kind: "tab", tabId: tab.id },
          }))
        : buildSearchItems({
            todos: activeTodos(),
            projects: activeProjects(),
            scope: scope(),
            searching: query().trim().length > 0,
            inTask: Boolean(activeTaskTodo()),
            includeDevActions: isDevelopmentBuild(),
            onPhone: isPhone,
            inConversation: phoneNav.routes().at(-1)?.name === "conversation",
            messageHits: messageHits(),
            query: query(),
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
      placeholder={tabsOnly() ? t("searchPalette.placeholderTabs") : t("searchPalette.placeholderAll")}
      accessibilityLabel={t("searchPalette.resultsLabel")}
      searchAccessibilityLabel={t("searchPalette.inputLabel")}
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
      empty={<Text class="py-8 text-center text-[13px] text-muted-foreground">{t("searchPalette.empty")}</Text>}
      searchSuffix={
        <If when={!tabsOnly()}>
          <View testID="search-palette-scopes" class="basis-full flex-row items-center px-2 pt-2">
            <SegmentedControl
              value={scope()}
              options={SEARCH_SCOPES}
              testIDPrefix="search-scope"
              size="sm"
              shape="pill"
              onChange={(id) => scope.set(id as SearchScope)}
            />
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
          accessibilityLabel={t("searchPalette.close")}
          onPressDown={close}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
        <View class="flex-1 items-center" style={{ paddingTop: isPhone ? barTop() + 8 : TOP_PX, pointerEvents: "box-none" }}>
          <FloatingSurface preset="palette" class={isPhone ? "bg-popover" : ""} testID="search-palette-overlay" width={panelWidth()}>
            <SearchPanel onNewConversation={props.onNewConversation} />
          </FloatingSurface>
        </View>
      </Overlay>
    </If>
  );
}
