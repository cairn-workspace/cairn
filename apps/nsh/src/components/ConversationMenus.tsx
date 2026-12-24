import { cleanup, Clipboard, createMotion, Easing, effect, keymap, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { currentWindow } from "nsh/desktop";
import {
  activeView,
  appZoom,
  currentConversationId,
  currentProject,
  loadCurrentMessages,
  openNativeMenu,
  openSettings,
  pickAndUploadFiles,
  pickAndUploadImages,
  retryActiveChief,
  rightOpen,
  rightWidth,
  selectView,
  setRightTab,
  settingsCache,
  sidebarOpen,
  sidebarLaidWidth,
} from "../store/app-store";
import { dimmedBehind } from "../ui/app-focus";
import { Icon } from "../ui/icons";
import { copyThreadLink } from "../ui/task-menu";
import { NativeTooltip } from "../ui/native-tooltip";
import { OptionDetail, OptionRow } from "../ui/option-row";
import { rightSlide, sidebarSlide } from "../ui/panel-slide";
import { NativePopover, NativePressButton } from "../ui/primitives";
import { SearchField } from "../ui/search-field";
import { OPTION_ROW } from "../ui/surface-tokens";
import { TopBar } from "../ui/top-bar";
import type { ComposerDesk } from "./ComposerDesk";
import { COLLAPSED_ACTIONS_RIGHT } from "./Sidebar";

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

type RoundLeave = { id: string; label: string; onPress: () => void };

export function ComposerPlusMenu(props: { desk: ComposerDesk; popupWidth: number; composer: () => ViewRef | undefined; leave?: RoundLeave | null }) {
  const id = (name: string) => `${props.desk.prefix}composer-${name}`;
  const open = signal(false);
  const query = signal("");
  const highlighted = signal(0);
  const glyph = createMotion();
  const crossed = () => open() || Boolean(props.leave);
  let glyphOpen = false;
  effect(() => {
    void query();
    highlighted.set(0);
  });
  effect(() => {
    const next = crossed();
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
      { id: "files", label: "文件", icon: "file", run: () => void pickAndUploadFiles(props.desk.files) },
      { id: "images", label: "图片", icon: "image", run: () => void pickAndUploadImages(props.desk.files) },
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
      testID={id("plus-popover")}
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
        <NativeTooltip text={props.leave?.label ?? "添加"} keys={props.leave ? ["Esc"] : undefined} disabled={open()} testID={`tooltip-${id("plus")}`}>
          <NativePressButton
            testID={props.leave?.id ?? id("plus-btn")}
            active={open()}
            onHover={warmAnchor}
            onPressDown={() => {
              if (!props.leave) toggle();
            }}
            onPress={() => props.leave?.onPress()}
            accessibilityLabel={props.leave?.label ?? (open() ? "关闭操作菜单" : "添加附件或上下文")}
            class="h-[34px] w-[34px] rounded-full items-center justify-center shrink-0"
          >
            {measure}
            <View testID={id("plus-glyph")} style={{ transform: glyph.transform }}>
              <Icon name="plus-20" size={20} tone={props.desk.question() ? "muted" : "fg"} />
            </View>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View testID={id("plus-popover-body")} class="w-full">
        <ArrowKeys onMove={move} />
        <View class="p-2">
          <If when={actions().length === 0}>
            <Text class="px-3 py-4 text-[13.5px] text-muted-foreground">没有匹配的操作</Text>
          </If>
          <Each of={actions()} key={(a) => a.id}>
            {(a, index) => (
              <OptionRow
                testID={id(`action-${a().id}`)}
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
        <View class="border-t-[0.5px] border-foreground/[0.08]">
          <SearchField
            bare
            testID={id("plus-search")}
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

export function ThreadTitleMenu(props: { title: string; onCopyConversation: () => void }) {
  return (
    <Button
      testID="thread-title-trigger"
      onPress={() => {
        const v = activeView();
        const convId = currentConversationId();
        const project = currentProject();
        openNativeMenu([
          {
            label: "刷新对话",
            symbol: "arrow.clockwise",
            onSelect: () => {
              void loadCurrentMessages();
            },
          },
          { label: "重试本轮", symbol: "arrow.triangle.2.circlepath", onSelect: () => void retryActiveChief() },
          { label: "复制链接", symbol: "link", onSelect: () => copyThreadLink(v) },
          { label: "复制整段对话", symbol: "doc.on.doc", onSelect: props.onCopyConversation },
          convId ? { label: "复制会话 ID", symbol: "number", onSelect: () => void Clipboard.writeText(convId) } : false,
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
        {props.title}
      </Text>
      <Icon name="chevron-down" size={16} tone="muted" />
    </Button>
  );
}

export function ConversationTopBar(props: { title: () => string; onCopyConversation: () => void }) {
  return (
    <TopBar>
      <View class="flex-1 flex-row items-center justify-between gap-2 px-3">
        <View
          class="flex-row items-center gap-2 flex-1 min-w-0"
          style={sidebarSlide.rider(sidebarLaidWidth() - COLLAPSED_ACTIONS_RIGHT)}
        >
          <If when={!sidebarOpen()}>
            <View class="shrink-0" style={{ width: collapsedTitleRoom() }} />
          </If>
          <ThreadTitleMenu title={props.title()} onCopyConversation={props.onCopyConversation} />
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0" style={rightSlide.rider(RIGHT_TOGGLE_ROOM - rightWidth())}>
          <If when={!rightOpen()}>
            <View class="w-9 shrink-0" />
          </If>
        </View>
      </View>
    </TopBar>
  );
}
