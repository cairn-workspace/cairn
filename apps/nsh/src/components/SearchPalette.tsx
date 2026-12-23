import { cleanup, effect, keymap, signal, Text, View } from "nsh";
import { Command } from "nsh/base";
import { currentWindow } from "nsh/desktop";
import {
  buildSearchItems,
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
  appZoom,
  openOnboarding,
  openSettings,
  rightTabs,
  searchOpen,
  selectView,
  setRightTab,
} from "../store/app-store";
import { FloatingSurface, FloatingWindow } from "../ui/floating-primitives";
import { CairnMark, Icon } from "../ui/icons";
import { copyThreadLink, renameCurrentTask } from "../ui/task-menu";
import { openFind } from "./ConversationFind";
import { copyConversation, copyLatestReply, modelPickerOpen, toggleVoiceInput } from "./ConversationPane";
import { OptionContent, OptionDetail, OptionHeading, SegmentButton } from "../ui/option-row";
import { KeyCap, StatusDot } from "../ui/primitives";
import { OPTION_ROW } from "../ui/surface-tokens";
import { withLatinSpaces } from "../lib/task-standing";

const PANEL_WIDTH = 560;
const LIST_MAX_HEIGHT = 330;
const TOP_RATIO = 0.16;

const ACTIONS: Record<string, () => void> = {
  "copy-reply": () => copyLatestReply(),
  "copy-link": () => copyThreadLink(activeView()),
  "copy-conversation": () => copyConversation(),
  "add-files": () => void pickAndUploadFiles(),
  rename: () => renameCurrentTask(),
  model: () => modelPickerOpen.set(true),
  voice: () => toggleVoiceInput(),
  find: () => openFind(),
  usage: () => openSettings("usage"),
  terminal: () => setRightTab("terminal"),
  computers: () => setRightTab("computers"),
  memory: () => setRightTab("memory"),
  settings: () => openSettings("account"),
  "git-settings": () => openSettings("git"),
  onboarding: () => openOnboarding(),
};

const keysOf = (label: string) => label.match(/[⌃⌥⇧⌘]|[^⌃⌥⇧⌘+]+/g) ?? [];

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
  const scope = signal<SearchScope>("all");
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
      separator={false}
      searchBarClass="h-12 px-4 flex-row items-center border-b-[0.5px] border-foreground/[0.08]"
      searchClass="flex-1 text-[15px] text-foreground"
      listClass="p-2"
      listStyle={{ maxHeight: LIST_MAX_HEIGHT }}
      itemClass={`${OPTION_ROW.shape} focus:bg-foreground/[0.1]`}
      itemStyle={{ borderCurve: "continuous" }}
      renderGroup={(g) => <OptionHeading label={g.heading} />}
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
          <View testID="search-palette-scopes" class="flex-row items-center gap-0.5 shrink-0">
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
  const host = currentWindow();

  const origin = () => {
    const content = host.state()?.contentBounds;
    if (!content) return undefined;
    return {
      x: Math.round(content.origin.x + (content.size.width - PANEL_WIDTH * appZoom()) / 2),
      y: Math.round(content.origin.y + content.size.height * TOP_RATIO),
    };
  };

  return (
    <FloatingWindow
      id="search-palette"
      parent={host}
      open={searchOpen() !== false}
      defaultPosition={origin()}
      zoom={appZoom()}
      onFocusChange={(e) => {
        if (!e.focused) searchOpen.set(false);
      }}
      onOpenChange={(e) => {
        if (!e.open) searchOpen.set(false);
      }}
    >
      <FloatingSurface preset="popover" testID="search-palette-overlay" width={PANEL_WIDTH} zoom={appZoom()}>
        <SearchPanel onNewConversation={props.onNewConversation} />
      </FloatingSurface>
    </FloatingWindow>
  );
}
