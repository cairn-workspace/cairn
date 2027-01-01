import { MenuButton } from "../../ui/menu-button";
import { isPhone } from "../../lib/phone";
import { cleanup, Clipboard, createMotion, Easing, effect, keymap, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo, RightTabId } from "../../api/types";
import { t } from "../../i18n";
import { taskOriginConversation } from "../../lib/task-origin";
import { taskStanding } from "../../lib/task-standing";
import type { TaskAccountState } from "../../lib/task-account";
import { childrenOf, projectConversationTimeline } from "../../lib/work-trace";
import {
  activeView,
  RIGHT_TAB_LABELS,
  appZoom,
  bootstrapData,
  closeTaskThreadHelper,
  currentConversationId,
  currentProject,
  currentTodo,
  helperSessions,
  helperView,
  inspectTaskThreadHelper,
  taskThreadOf,
  loadCurrentMessages,
  nativeAgents,
  openPhoneDrawer,
  openSettings,
  pickAndUploadFiles,
  pickAndUploadImages,
  retryActiveChief,
  rightOpen,
  rightWidth,
  runTodoAction,
  searchOpen,
  selectView,
  setRightTab,
  settingsCache,
  sidebarOpen,
  traceLocale,
  sidebarLaidWidth,
} from "../../store/app-store";
import { dimmedBehind } from "../../ui/app-focus";
import { Icon } from "../../ui/icons";
import { copyThreadLink, renamingTask } from "../../ui/task-menu";
import { SkeletonMessages } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { StateSign } from "../../ui/state-sign";
import { signOf } from "../tasks/TaskGroup";
import { OptionDetail, OptionRow } from "../../ui/option-row";
import { rightSlide, sidebarSlide } from "../../ui/panel-slide";
import { GlassFill } from "../../ui/glass-fill";
import { GlassCircleButton, glassCapsuleStyle, NativePopover, NativePressButton } from "../../ui/primitives";
import { SearchField } from "../../ui/search-field";
import { glassOverPage, OPTION_ROW, SURFACE_PRESETS, surfaceShellClass } from "../../ui/surface-tokens";
import { PhoneBack, TopBar } from "../../ui/top-bar";
import { hostWindow } from "../../ui/host-window";
import { OarRecordRow } from "./ConversationMessageParts";
import { COLLAPSED_ACTIONS_RIGHT } from "../shell/Sidebar";
import { traceText } from "./WorkTrace";

export interface ComposerAction {
  id: string;
  label: string;
  icon: string;
  hint?: string;
  run: () => void;
}

const RIGHT_TOGGLE_ROOM = 42;
const PHONE_PANELS: readonly RightTabId[] = ["tasks", "outputs", "browser", "computers", "memory"];
const TITLE_GAP = 8;
const collapsedTitleRoom = () => COLLAPSED_ACTIONS_RIGHT - hostWindow().titleBar().left - TITLE_GAP;

function ArrowKeys(props: { onMove: (by: number) => void }) {
  cleanup(keymap.bind({ up: () => props.onMove(-1), down: () => props.onMove(1) }, { when: "always" }));
  return null;
}

type RoundLeave = { id: string; label: string; onPress: () => void };

export function ComposerPlusMenu(props: {
  quiet: boolean;
  popupWidth: number;
  composer: () => ViewRef | undefined;
  leave?: RoundLeave | null;
  open?: () => boolean;
  onOpenChange?: (open: boolean) => void;
  popoverTestID?: string;
  triggerTestID?: string;
  onPickFiles?: () => void;
  onPickImages?: () => void;
  extraActions?: () => ComposerAction[];
}) {
  const internalOpen = signal(false);
  const open = () => (props.open ? props.open() : internalOpen());
  const setOpen = (next: boolean) => {
    if (props.onOpenChange) props.onOpenChange(next);
    else internalOpen.set(next);
  };
  const query = signal("");
  const highlighted = signal(0);
  const glyph = createMotion();
  const crossed = () => open() || Boolean(props.leave);
  let glyphOpen = false;
  let lastQuery = untracked(query);
  effect(() => {
    const next = query();
    if (next === lastQuery) return;
    lastQuery = next;
    if (untracked(highlighted) !== 0) queueMicrotask(() => highlighted.set(0));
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
      {
        id: "files",
        label: t("convMenu.files"),
        icon: "file",
        run: () => (props.onPickFiles ? props.onPickFiles() : void pickAndUploadFiles()),
      },
      {
        id: "images",
        label: t("convMenu.images"),
        icon: "image",
        run: () => (props.onPickImages ? props.onPickImages() : void pickAndUploadImages()),
      },
      { id: "computers", label: t("convMenu.computers"), icon: "monitor", run: () => setRightTab("computers") },
      {
        id: "mcp",
        label: t("convMenu.mcp"),
        icon: "plug",
        hint: mcpCount() > 0 ? t("convMenu.mcpCount", { count: mcpCount() }) : t("convMenu.mcpSetup"),
        run: () => openSettings("apps"),
      },
      ...(props.extraActions ? props.extraActions() : []),
    ];
    const q = query().trim().toLowerCase();
    return q ? list.filter((a) => `${a.label} ${a.hint ?? ""}`.toLowerCase().includes(q)) : list;
  };

  const run = (a: ComposerAction) => {
    setOpen(false);
    query.set("");
    a.run();
  };

  return (
    <NativePopover
      testID={props.popoverTestID ?? "composer-plus-popover"}
      zoom={appZoom()}
      placeAgainst={props.composer}
      open={open()}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) query.set("");
      }}
      width={props.popupWidth}
      estimatedHeight={201}
      placement="top"
      align="start"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativeTooltip
          text={props.leave ? props.leave.label : t("convMenu.addTooltip")}
          disabled={open()}
          testID="tooltip-composer-plus"
        >
          <NativePressButton
            testID={props.leave ? props.leave.id : (props.triggerTestID ?? "composer-plus-btn")}
            active={open()}
            onHover={warmAnchor}
            onPressDown={() => {
              if (props.leave) props.leave.onPress();
              else toggle();
            }}
            accessibilityLabel={props.leave ? props.leave.label : open() ? t("convMenu.closeActions") : t("convMenu.addAttachment")}
            class="h-7 w-7 rounded-full items-center justify-center shrink-0"
          >
            {measure}
            <View testID="composer-plus-glyph" style={{ transform: glyph.transform }}>
              <Icon name="plus-20" size={18} tone={props.quiet && !props.leave ? "muted" : "fg"} />
            </View>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View testID="composer-plus-popover-body" class="w-full">
        <ArrowKeys onMove={move} />
        <View class="p-2">
          <If when={actions().length === 0}>
            <Text class="px-3 py-4 text-[13px] text-muted-foreground">{t("convMenu.noMatch")}</Text>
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
        <View class="border-t-[0.5px] border-foreground/[0.08]">
          <SearchField
            bare
            testID="composer-plus-search"
            autoFocus={!isPhone}
            value={query()}
            onChange={(v) => query.set(v)}
            onSubmit={() => {
              const chosen = actions()[highlighted()];
              if (chosen) run(chosen);
            }}
            submitBehavior="submit"
            placeholder={t("convMenu.searchPlaceholder")}
          />
        </View>
      </View>
    </NativePopover>
  );
}

const helperState = (status = "") => traceText().helperStates[status] ?? status;

export function WorkerHelpersMenu() {
  const sessions = () => childrenOf(currentTodo()?.oarSessionId ?? "", helperSessions());
  return (
    <If when={sessions().length > 0 || nativeAgents().length > 0}>
      <MenuButton
        testID="show-helpers"
        style={glassCapsuleStyle}
        class="group h-7 px-2.5 flex-row items-center gap-1 hover:bg-foreground/[0.055]"
        items={() => [
          ...sessions().map((h) => ({
            label: h.runtime + " · " + helperState(h.status) + " · " + h.id.slice(-6),
            onSelect: () => {
              const todo = currentTodo();
              if (todo) void inspectTaskThreadHelper(todo.id, h);
            },
          })),
          ...nativeAgents().map((path) => ({ label: t("convMenu.builtinPrefix", { path: path.join(" / ") }), disabled: true })),
        ]}
      >
        <GlassFill corner={999} pressable />
        <Text class="text-[12px] font-medium text-muted-foreground">
          {[
            t("convMenu.assistantCount", { count: sessions().length }),
            ...(nativeAgents().length ? [t("convMenu.builtinCount", { count: nativeAgents().length })] : []),
          ].join(" · ")}
        </Text>
      </MenuButton>
    </If>
  );
}

export function HelperTrace(props: {
  todo: () => CairnTodo | null | undefined;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
}) {
  const h = () => {
    const todo = props.todo();
    return todo ? taskThreadOf(todo.id).helperView : null;
  };
  return (
    <If when={h()}>
      <View class="gap-3 w-full" testID="helper-inspector">
        <Button
          testID="close-helper"
          onPress={() => {
            const todo = props.todo();
            if (todo) closeTaskThreadHelper(todo.id);
          }}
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
          <SkeletonMessages label={t("convMenu.loadingSessions")} />
        </If>
        <If when={!h()?.loading && !h()?.error && !h()?.records.length}>
          <Text class="text-[14px] text-muted-foreground">{t("convMenu.emptySessions")}</Text>
        </If>
        <Each
          of={projectConversationTimeline({ mode: "worker", records: h()?.records ?? [], active: h()?.session.status === "active" }).items}
          key={(r) => r.key}
        >
          {(item) => (
            <View
              ref={(el) => {
                if (item().kind === "assistant") props?.onAssistantView?.(item().key, el ?? null);
              }}
            >
              <OarRecordRow item={item()} />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export function ThreadTitleMenu(props: { title: string; onCopyConversation: () => void }) {
  return (
    <MenuButton
      testID="thread-title-trigger"
      items={() => {
        const v = activeView();
        const convId = currentConversationId();
        const project = currentProject();
        const todo = currentTodo();
        return [
          {
            label: t("convMenu.refresh"),
            symbol: "arrow.clockwise",
            onSelect: () => {
              void loadCurrentMessages();
            },
          },
          v.kind !== "worker"
            ? {
                label: t("convMenu.retryTurn"),
                symbol: "arrow.triangle.2.circlepath",
                onSelect: () => void retryActiveChief(),
              }
            : false,
          v.kind === "worker" && todo
            ? todo.archivedAt != null
              ? {
                  label: t("convMenu.restoreTask"),
                  symbol: "arrow.uturn.backward",
                  onSelect: () => void runTodoAction(todo.id, "unarchive"),
                }
              : {
                  label: t("convMenu.archiveTask"),
                  symbol: "archivebox",
                  onSelect: () => void runTodoAction(todo.id, "archive"),
                }
            : false,
          v.kind === "worker" && todo ? { label: t("convMenu.renameTask"), symbol: "pencil", onSelect: () => renamingTask.set(todo) } : false,
          { label: t("convMenu.copyLink"), symbol: "link", onSelect: () => copyThreadLink(v) },
          { label: t("convMenu.copyConversation"), symbol: "doc.on.doc", onSelect: props.onCopyConversation },
          convId || todo?.oarSessionId
            ? {
                label: t("convMenu.copySessionId"),
                symbol: "number",
                onSelect: () => {
                  void Clipboard.writeText(todo?.oarSessionId ?? convId ?? "");
                },
              }
            : false,
          project
            ? {
                label: t("convMenu.openProject"),
                symbol: "folder",
                onSelect: () => selectView({ kind: "project", projectId: project.id }),
              }
            : false,
        ];
      }}
      style={isPhone ? { ...SURFACE_PRESETS.capsule, minHeight: 44 } : undefined}
      class={
        isPhone
          ? `group min-w-0 shrink flex-row items-center gap-2 px-3.5 ${surfaceShellClass("capsule")} ${dimmedBehind()}`
          : `h-7 min-w-0 shrink rounded-lg px-2 flex-row items-center gap-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14] transition-colors duration-100 ${dimmedBehind()}`
      }
    >
      <If when={isPhone}>
        <GlassFill corner={999} pressable />
        <View testID="phone-title-dot" class="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: "rgb(214, 104, 72)" }} />
      </If>
      <Text class="min-w-0 shrink text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
        {props.title}
      </Text>
      <Icon name="chevron-down" size={16} tone="muted" />
    </MenuButton>
  );
}

function TaskStateButton(props: { todo: CairnTodo }) {
  const sign = () => signOf(props.todo);
  return (
    <NativeTooltip text={taskStanding(props.todo)} placement="bottom" testID="tooltip-task-state">
      <View
        testID="task-state"
        role="image"
        accessibilityLabel={taskStanding(props.todo)}
        class="h-7 w-7 shrink-0 items-center justify-center"
      >
        <StateSign state={sign().state} tone={sign().tone} />
      </View>
    </NativeTooltip>
  );
}

export function ConversationTopBar(props: { title: () => string; onCopyConversation: () => void }) {
  if (isPhone) {
    const back = PhoneBack();
    return (
      <TopBar>
        <If when={!back}>
          <GlassCircleButton
            testID="phone-drawer-btn"
            icon="menu-lines"
            accessibilityLabel={t("phone.drawer")}
            size={44}
            onPress={() => openPhoneDrawer()}
          />
        </If>
        <View class="min-w-0 flex-1 flex-row items-center justify-center px-2">
          <ThreadTitleMenu title={props.title()} onCopyConversation={props.onCopyConversation} />
        </View>
        <If when={activeView().kind === "worker" && currentTodo()}>
          <WorkerHelpersMenu />
        </If>
        <View
          testID="phone-top-actions-capsule"
          style={{ ...SURFACE_PRESETS.capsule, ...glassOverPage(), height: 44 }}
          class={`shrink-0 flex-row items-center ${surfaceShellClass("capsule")}`}
        >
          <GlassFill corner={999} />
          <Button
            testID="phone-quick-search"
            accessibilityLabel={t("phone.quickSearchLabel")}
            onPress={() => searchOpen.set("all")}
            style={{ width: 44, height: 44 }}
            class="items-center justify-center rounded-l-full active:bg-foreground/[0.12]"
          >
            <Icon name="search" size={18} tone="fg" />
          </Button>
          <View class="h-5 w-[0.5px] bg-foreground/[0.14]" />
          <MenuButton
            testID="phone-panels"
            accessibilityLabel={t("phone.panelsLabel")}
            items={() => PHONE_PANELS.map((id) => ({ label: RIGHT_TAB_LABELS[id], onSelect: () => setRightTab(id) }))}
            style={{ width: 44, height: 44 }}
            class="items-center justify-center rounded-r-full active:bg-foreground/[0.12]"
          >
            <Icon name="ellipsis-vertical" size={18} tone="fg" />
          </MenuButton>
        </View>
      </TopBar>
    );
  }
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
          <If when={activeView().kind === "worker" && !helperView() ? taskOriginConversation(currentTodo(), bootstrapData(), traceLocale()) : null}>
            {(origin) => (
              <View class="flex-row items-center gap-1 shrink-0 max-w-[200px]">
                <Button
                  testID="task-origin-breadcrumb"
                  onPress={() => selectView(origin().view)}
                  class="rounded-md px-1.5 py-1 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
                >
                  <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {origin().title}
                  </Text>
                </Button>
                <Icon name="chevron-right" size={12} tone="muted" />
              </View>
            )}
          </If>
          <ThreadTitleMenu title={props.title()} onCopyConversation={props.onCopyConversation} />
          <If when={activeView().kind === "worker" && currentTodo() && !helperView()}>
            <TaskStateButton todo={currentTodo()!} />
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0" style={rightSlide.rider(RIGHT_TOGGLE_ROOM - rightWidth())}>
          <If when={activeView().kind === "worker" && currentTodo()}>
            <WorkerHelpersMenu />
          </If>
          <If when={!rightOpen()}>
            <View class="w-9 shrink-0" />
          </If>
        </View>
      </View>
    </TopBar>
  );
}
