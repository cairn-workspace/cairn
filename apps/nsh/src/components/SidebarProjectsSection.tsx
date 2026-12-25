import { cleanup, Clipboard, colorScheme, keymap, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import {
  isDoubleClickPress,
  listMoveTargetGroups,
} from "../../../../packages/shared/src/sidebar-groups";
import {
  filterSidebarTodos,
  groupSidebarTodosByStatus,
  type SidebarTaskState,
} from "../lib/sidebar-list-options";
import {
  activeTaskTodo,
  activeTodos,
  activeView,
  bootstrapData,
  cancelSidebarInlineEdit,
  connectAndBootstrap,
  connectionState,
  createProjectOpen,
  createSidebarGroupForProject,
  DEFAULT_PROJECT_GROUP,
  dissolveSidebarGroup,
  editingGroupName,
  editingProjectId,
  foldedGroups,
  foldedProjects,
  groupedProjects,
  moveSidebarProject,
  openNativeMenu,
  openProjectSettings,
  renameSidebarGroup,
  renameSidebarProject,
  selectView,
  startEditingGroup,
  startEditingProject,
  isTodoManualUnread,
  sidebarListOptions,
  tasksBySection,
  todoSection,
  todosForProject,
  toggleGroupFold,
  toggleProjectFold,
} from "../store/app-store";
import { archiveProject } from "../store/project-settings";
import { ReorderableRow, reorderDragOf } from "../ui/drag-reorder";
import { EmptyLine } from "../ui/feedback";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon, projectIconName } from "../ui/icons";
import { EntityHover } from "../ui/entity-hover";
import { BranchLineRow, StatusDot } from "../ui/primitives";
import { ELEVATION, FILL } from "../ui/surface-tokens";
import { copyThreadLink, openTask, openTaskMenu } from "../ui/task-menu";
import { t } from "../i18n";
import { projectColorValue } from "../lib/project-colors";
import { taskTone, withLatinSpaces } from "../lib/task-standing";

const SIDEBAR_PROJECT_DRAG_GROUP = "sidebar-project";
const MAX_INLINE_NAME_CHARS = 120;

function InlineRenameInput(props: {
  testID: string;
  initialValue: string;
  accessibilityLabel: string;
  class?: string;
  onSave: (nextValue: string) => void | Promise<unknown>;
  onCancel: () => void;
}) {
  const draft = signal(props.initialValue);
  let settled = false;

  const cancel = () => {
    if (settled) return;
    settled = true;
    props.onCancel();
  };

  const commit = () => {
    if (settled) return;
    settled = true;
    const value = untracked(draft);
    props.onCancel();
    void props.onSave(value);
  };

  cleanup(keymap.bind({ escape: cancel }, { when: "always", overFocused: true }));

  return (
    <Input
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      autoFocus
      selectTextOnFocus
      maxLength={MAX_INLINE_NAME_CHARS}
      value={draft()}
      onChange={(e) => draft.set(e.value)}
      onSubmit={commit}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Escape") cancel();
      }}
      class={`min-w-0 flex-1 rounded-[6px] border-[0.5px] border-foreground/20 bg-background/90 px-1.5 text-[13px] text-foreground ${props.class ?? ""}`}
    />
  );
}

function ProjectRow(props: {
  projectId: string;
  name: string;
  icon?: string | null;
  color?: string | null;
  group: string;
  nextId: string | null;
  hasWaiting?: boolean;
}) {
  const hovered = signal(false);
  let lastPressAt = 0;
  const folded = () => Boolean(foldedProjects()[props.projectId]);
  const isSelected = () => {
    const v = activeView();
    return v.kind === "project" && v.projectId === props.projectId;
  };
  const isEditing = () => editingProjectId() === props.projectId;
  const workers = () => todosForProject(props.projectId);

  const openProjectContextMenu = (at: { x: number; y: number }) => {
    const targetGroups = listMoveTargetGroups(
      groupedProjects().map((g) => g.name),
      props.group,
      DEFAULT_PROJECT_GROUP,
    );
    const moveSubmenu: MenuItem[] = [
      ...targetGroups.map((target) => ({
        label: target.name,
        checked: target.current,
        disabled: target.current,
        onSelect: () => moveSidebarProject(props.projectId, { group: target.name, beforeId: null }),
      })),
      { type: "separator" },
      {
        label: t("sidebarProjects.newGroup"),
        symbol: "folder.badge.plus",
        onSelect: () => {
          createSidebarGroupForProject(props.projectId);
        },
      },
    ];
    openNativeMenu(
      [
        {
          label: t("sidebarProjects.openChat"),
          symbol: "bubble.left",
          onSelect: () => selectView({ kind: "project", projectId: props.projectId }),
        },
        {
          label: t("sidebarProjects.rename"),
          symbol: "pencil",
          onSelect: () => startEditingProject(props.projectId),
        },
        {
          label: t("sidebarProjects.moveToGroup"),
          symbol: "folder",
          submenu: moveSubmenu,
        },
        {
          label: t("sidebarProjects.settings"),
          symbol: "gearshape",
          onSelect: () => openProjectSettings(props.projectId),
        },
        {
          label: folded() ? t("sidebarProjects.expandTasks") : t("sidebarProjects.collapseTasks"),
          symbol: folded() ? "chevron.down" : "chevron.right",
          onSelect: () => toggleProjectFold(props.projectId),
        },
        { type: "separator" },
        {
          label: t("sidebarProjects.copyLink"),
          symbol: "link",
          onSelect: () => copyThreadLink({ kind: "project", projectId: props.projectId }),
        },
        {
          label: t("sidebarProjects.copyId"),
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(props.projectId);
          },
        },
        {
          label: t("sidebarProjects.archive"),
          symbol: "archivebox",
          onSelect: () => void archiveProject({ id: props.projectId, name: props.name }),
        },
        {
          label: t("sidebarProjects.refresh"),
          symbol: "arrow.clockwise",
          onSelect: () => {
            void connectAndBootstrap();
          },
        },
      ],
      at,
    );
  };

  return (
    <View class="gap-0.5">
      <ReorderableRow
        group={SIDEBAR_PROJECT_DRAG_GROUP}
        id={props.projectId}
        testID={`project-row-${props.projectId}`}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
        preview={
          <View class={`h-8 flex-row items-center gap-1.5 rounded-[10px] bg-sidebar-accent px-2.5 ${ELEVATION.floating}`}>
            <Icon name={projectIconName(props.icon, props.name)} size={16} tone="fg" color={projectColorValue(props.color, colorScheme() === "dark")} />
            <Text class="text-[13px] text-sidebar-accent-foreground">{props.name}</Text>
          </View>
        }
        onReorder={(draggedId, _targetId, edge) => {
          moveSidebarProject(draggedId, { group: props.group, beforeId: edge === "before" ? props.projectId : props.nextId });
        }}
        class={`h-8 flex-row items-center rounded-[10px] px-1.5 gap-1 ${
          isSelected() ? FILL.selected : "hover:bg-foreground/[0.055]"
        }`}
      >
        <Button
          testID={`project-fold-${props.projectId}`}
          accessibilityLabel={folded() ? t("sidebarProjects.expandNamed", { name: props.name }) : t("sidebarProjects.collapseNamed", { name: props.name })}
          onPress={() => toggleProjectFold(props.projectId)}
          class="h-6 w-6 items-center justify-center"
        >
          <If when={hovered()}>
            <FoldChevron open={!folded()} />
          </If>
          <If when={!hovered()}>
            <Icon
              name={projectIconName(props.icon, props.name)}
              size={16}
              tone={isSelected() ? "fg" : "muted"}
              color={projectColorValue(props.color, colorScheme() === "dark")}
            />
          </If>
        </Button>
        <If when={isEditing()}>
          <InlineRenameInput
            testID={`project-rename-input-${props.projectId}`}
            accessibilityLabel={t("sidebarProjects.renameProjectLabel")}
            initialValue={props.name}
            class="h-6"
            onSave={(next) => renameSidebarProject(props.projectId, next)}
            onCancel={cancelSidebarInlineEdit}
          />
        </If>
        <If when={!isEditing()}>
          <EntityHover entity={{ kind: "project", id: props.projectId, label: props.name }} placement="right" class="flex-1">
            <Button
              testID={`project-open-${props.projectId}`}
              onPressDown={() => selectView({ kind: "project", projectId: props.projectId })}
              onPress={() => {
                const now = Date.now();
                if (isDoubleClickPress(1, now, lastPressAt)) {
                  lastPressAt = 0;
                  startEditingProject(props.projectId);
                  return;
                }
                lastPressAt = now;
                selectView({ kind: "project", projectId: props.projectId });
              }}
              onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
              class="flex-1 h-7 justify-center"
            >
              <Text
                class={`text-[13px] ${
                  isSelected() ? "text-sidebar-accent-foreground" : "text-sidebar-foreground/85"
                }`}
                style={{ numberOfLines: 1 }}
              >
                {props.name}
              </Text>
            </Button>
          </EntityHover>
        </If>
        <If when={props.hasWaiting}>
          <StatusDot tone="waiting" size={6} />
        </If>
        <If when={workers().length > 0}>
          <Text class="pr-1.5 font-mono text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{workers().length}</Text>
        </If>
      </ReorderableRow>

      <If when={!folded() && workers().length > 0}>
        <View class="pl-2 gap-0">
          <Each of={workers()} key={(w) => w.id}>
            {(w, idx) => {
              const selected = () => activeTaskTodo()?.id === w().id;
              return (
                <EntityHover entity={{ kind: "todo", id: w().id, label: w().title }} placement="right">
                  <BranchLineRow
                    todo={w()}
                    testID={`worker-row-${w().id}`}
                    isLast={idx() === workers().length - 1}
                    title={withLatinSpaces(w().title)}
                    active={selected()}
                    unread={isTodoManualUnread(w().id)}
                    unreadTestID={`worker-unread-dot-${w().id}`}
                    onPress={() => openTask(w())}
                    onContextMenu={(e) => openTaskMenu(w(), e)}
                  />
                </EntityHover>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function SidebarProjectsSection() {
  const waitingTodos = () => tasksBySection().find((s) => s.id === "needs_input")?.items ?? [];
  const waitingProjectIds = () =>
    new Set(
      waitingTodos()
        .map((t) => t.projectId)
        .filter((id): id is string => Boolean(id)),
    );

  const openGroupContextMenu = (groupName: string, at: { x: number; y: number }) => {
    if (groupName === DEFAULT_PROJECT_GROUP) return;
    openNativeMenu(
      [
        {
          label: t("sidebarProjects.rename"),
          symbol: "pencil",
          onSelect: () => startEditingGroup(groupName),
        },
        {
          label: t("sidebarProjects.dissolveGroup"),
          symbol: "folder.badge.minus",
          onSelect: () => void dissolveSidebarGroup(groupName),
        },
      ],
      at,
    );
  };

  const statusHeading = (id: SidebarTaskState): string => {
    switch (id) {
      case "needs_input":
        return t("sidebarOptions.stateNeedsInput");
      case "working":
        return t("sidebarOptions.stateWorking");
      case "failed":
        return t("sidebarOptions.stateFailed");
      case "up_next":
        return t("sidebarOptions.stateUpNext");
      case "resolved":
        return t("sidebarOptions.stateResolved");
    }
  };

  const filteredTodos = () => filterSidebarTodos(activeTodos(), sidebarListOptions(), todoSection);
  const statusBuckets = () => groupSidebarTodosByStatus(filteredTodos(), todoSection);
  const visibleGroups = () => {
    const projectFilter = sidebarListOptions().projectId;
    if (!projectFilter) return groupedProjects();
    return groupedProjects()
      .map((g) => ({ ...g, projects: g.projects.filter((p) => p.id === projectFilter) }))
      .filter((g) => g.projects.length > 0);
  };

  return (
    <View class="gap-1">
      <If when={sidebarListOptions().groupBy === "status"}>
        <Each of={statusBuckets()} key={(b) => b.id}>
          {(bucket) => (
            <View testID={`sidebar-status-group-${bucket().id}`} class="gap-0.5">
              <View class="flex-row items-center justify-between px-2.5 py-1">
                <Text class="text-[13px] text-muted-foreground">{statusHeading(bucket().id)}</Text>
                <Text class="font-mono text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                  {bucket().items.length}
                </Text>
              </View>
              <Each of={bucket().items} key={(w) => w.id}>
                {(w, idx) => (
                  <EntityHover entity={{ kind: "todo", id: w().id, label: w().title }} placement="right">
                    <BranchLineRow
                      todo={w()}
                      testID={`worker-row-${w().id}`}
                      isLast={idx() === bucket().items.length - 1}
                      title={withLatinSpaces(w().title)}
                      active={activeTaskTodo()?.id === w().id}
                      unread={isTodoManualUnread(w().id)}
                      unreadTestID={`worker-unread-dot-${w().id}`}
                      onPress={() => openTask(w())}
                      onContextMenu={(e) => openTaskMenu(w(), e)}
                    />
                  </EntityHover>
                )}
              </Each>
            </View>
          )}
        </Each>
        <If when={statusBuckets().length === 0}>
          <EmptyLine testID="sidebar-empty-filtered" text={t("sidebarOptions.emptyFiltered")} class="px-3 py-2" />
        </If>
      </If>
      <If when={sidebarListOptions().groupBy === "none"}>
        <View testID="sidebar-flat-task-list" class="gap-0.5">
          <Each of={filteredTodos()} key={(w) => w.id}>
            {(w, idx) => (
              <EntityHover entity={{ kind: "todo", id: w().id, label: w().title }} placement="right">
                <BranchLineRow
                  todo={w()}
                  testID={`worker-row-${w().id}`}
                  isLast={idx() === filteredTodos().length - 1}
                  title={withLatinSpaces(w().title)}
                  active={activeTaskTodo()?.id === w().id}
                  unread={isTodoManualUnread(w().id)}
                  unreadTestID={`worker-unread-dot-${w().id}`}
                  onPress={() => openTask(w())}
                  onContextMenu={(e) => openTaskMenu(w(), e)}
                />
              </EntityHover>
            )}
          </Each>
          <If when={filteredTodos().length === 0}>
            <EmptyLine testID="sidebar-empty-filtered" text={t("sidebarOptions.emptyFiltered")} class="px-3 py-2" />
          </If>
        </View>
      </If>
      <If when={sidebarListOptions().groupBy === "project"}>
        <Each of={visibleGroups()} key={(g) => g.name}>
      {(group) => {
        const gFolded = () => Boolean(foldedGroups()[group().name]);
        const isEditing = () => editingGroupName() === group().name;
        const isDefault = () => group().name === DEFAULT_PROJECT_GROUP;
        return (
          <View class="gap-0.5">
            <View
              testID={`project-group-${group().name}`}
              canDrop={(value) => reorderDragOf(value, SIDEBAR_PROJECT_DRAG_GROUP) !== null}
              onDrop={(e) => {
                const drag = reorderDragOf(e.value, SIDEBAR_PROJECT_DRAG_GROUP);
                if (drag) moveSidebarProject(drag.id, { group: group().name, beforeId: null });
              }}
              onContextMenu={(e) => openGroupContextMenu(group().name, e.pagePosition)}
              class="group flex-row items-center justify-between px-2.5 py-1 gap-1 rounded-[8px] data-drag-over:bg-sidebar-accent/55"
            >
              <If when={isEditing()}>
                <InlineRenameInput
                  testID={`group-rename-input-${group().name}`}
                  accessibilityLabel={t("sidebarProjects.renameGroupLabel")}
                  initialValue={group().name}
                  class="h-6"
                  onSave={(next) => renameSidebarGroup(group().name, next)}
                  onCancel={cancelSidebarInlineEdit}
                />
              </If>
              <If when={!isEditing()}>
                <Button
                  testID={`project-group-toggle-${group().name}`}
                  onPress={() => toggleGroupFold(group().name)}
                  onContextMenu={(e) => openGroupContextMenu(group().name, e.pagePosition)}
                  class="flex-1 flex-row items-center gap-1"
                >
                  <Text class="text-[13px] text-muted-foreground">{isDefault() ? t("settings.nav.projects") : group().name}</Text>
                  <FoldChevron open={!gFolded()} />
                </Button>
              </If>
              <If when={isDefault()}>
                <Button
                  testID="new-project-btn"
                  onPress={() => createProjectOpen.set(true)}
                  accessibilityLabel={t("sidebarProjects.newProject")}
                  class="h-5 w-5 rounded-md items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-foreground/[0.055]"
                >
                  <Icon name="plus" size={12} tone="muted" />
                </Button>
              </If>
            </View>
            <If when={!gFolded()}>
              <View class="gap-0.5">
                <Each of={group().projects} key={(p) => p.id}>
                  {(p, idx) => (
                    <ProjectRow
                      projectId={p().id}
                      name={p().name}
                      icon={p().icon}
                      color={p().color}
                      group={group().name}
                      nextId={group().projects[idx() + 1]?.id ?? null}
                      hasWaiting={waitingProjectIds().has(p().id)}
                    />
                  )}
                </Each>
                <If when={group().projects.length === 0 && (connectionState() === "connected" || bootstrapData() !== null)}>
                  <EmptyLine testID="sidebar-empty-projects" text={t("sidebarProjects.empty")} class="px-3 py-2" />
                </If>
              </View>
            </If>
          </View>
        );
      }}
        </Each>
      </If>
    </View>
  );
}
