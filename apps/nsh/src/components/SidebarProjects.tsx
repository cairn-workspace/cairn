import { EmptyLine } from "../ui/feedback";
import { Clipboard, colorScheme, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { projectColorValue } from "../lib/project-colors";
import { activeTaskTodo, activeView, bootstrapData, connectionState, connectAndBootstrap, createProjectOpen, DEFAULT_PROJECT_GROUP, foldedGroups, foldedProjects, groupedProjects, openNativeMenu, openProjectSettings, moveSidebarProject, selectView, tasksBySection, todosForProject, toggleGroupFold, toggleProjectFold, conversationUnread } from "../store/app-store";
import { archiveProject } from "../store/project-settings";
import { dissolveGroup, editingName, groupingProject, isEditing, putInGroup, renameGroup, renameProject } from "../store/sidebar-names";
import { InlineName } from "./SidebarNames";
import { FoldChevron } from "../ui/fold-chevron";
import { Icon, projectIconName } from "../ui/icons";
import { BranchLineRow, StatusDot } from "../ui/primitives";
import { FILL, ELEVATION } from "../ui/surface-tokens";
import { copyThreadLink, openTask, openTaskMenu } from "../ui/task-menu";
import { ReorderableRow, reorderDragOf } from "../ui/drag-reorder";
import { taskTone, withLatinSpaces } from "../lib/task-standing";

const SIDEBAR_PROJECT_DRAG_GROUP = "sidebar-project";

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
  const folded = () => Boolean(foldedProjects()[props.projectId]);
  const isSelected = () => {
    const v = activeView();
    return v.kind === "project" && v.projectId === props.projectId;
  };
  const workers = () => todosForProject(props.projectId);
  const editing = () => isEditing("project", props.projectId);
  const rename = () => editingName.set({ kind: "project", id: props.projectId });

  const openProjectContextMenu = (at: { x: number; y: number }) => {
    openNativeMenu(
      [
        {
          label: "打开项目对话",
          symbol: "bubble.left",
          onSelect: () => selectView({ kind: "project", projectId: props.projectId }),
        },
        { label: "重命名", symbol: "pencil", onSelect: rename },
        {
          label: "移到分组",
          symbol: "folder",
          submenu: [
            ...groupedProjects().map(({ name }) => ({
              label: name,
              checked: name === props.group,
              onSelect: () => putInGroup(props.projectId, name),
            })),
            { type: "separator" as const },
            { label: "新建分组…", onSelect: () => groupingProject.set(props.projectId) },
          ],
        },
        {
          label: "项目设置…",
          symbol: "gearshape",
          onSelect: () => openProjectSettings(props.projectId),
        },
        {
          label: folded() ? "展开任务列表" : "折叠任务列表",
          symbol: folded() ? "chevron.down" : "chevron.right",
          onSelect: () => toggleProjectFold(props.projectId),
        },
        { type: "separator" },
        {
          label: "复制链接",
          symbol: "link",
          onSelect: () => copyThreadLink({ kind: "project", projectId: props.projectId }),
        },
        {
          label: "复制项目 ID",
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(props.projectId);
          },
        },
        {
          label: "归档项目",
          symbol: "archivebox",
          onSelect: () => void archiveProject({ id: props.projectId, name: props.name }),
        },
        {
          label: "刷新数据",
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
          <View class={`h-8 flex-row items-center gap-1.5 rounded-row bg-sidebar-accent px-2.5 ${ELEVATION.floating}`}>
            <Icon name={projectIconName(props.icon, props.name)} size={16} tone="fg" color={projectColorValue(props.color, colorScheme() === "dark")} />
            <Text class="text-body text-sidebar-accent-foreground">{props.name}</Text>
          </View>
        }
        onReorder={(draggedId, _targetId, edge) => {
          moveSidebarProject(draggedId, { group: props.group, beforeId: edge === "before" ? props.projectId : props.nextId });
        }}
        class={`h-8 flex-row items-center rounded-row px-1.5 gap-1 ${
          isSelected() ? FILL.selected : "hover:bg-fill"
        }`}
      >
        <Button
          testID={`project-fold-${props.projectId}`}
          accessibilityLabel={folded() ? `展开 ${props.name}` : `折叠 ${props.name}`}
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
        <If when={editing()}>
          <InlineName
            testID={`project-name-${props.projectId}`}
            label="项目名称"
            name={props.name}
            onDone={(typed) => renameProject({ id: props.projectId, name: props.name }, typed)}
          />
        </If>
        <If when={!editing()}>
          <View
            role="button"
            focusable
            accessibilityLabel={props.name}
            testID={`project-open-${props.projectId}`}
            onPressDown={() => selectView({ kind: "project", projectId: props.projectId })}
            onPress={(e) => (e.clickCount === 2 ? rename() : selectView({ kind: "project", projectId: props.projectId }))}
            onContextMenu={(e) => openProjectContextMenu(e.pagePosition)}
            class="flex-1 h-7 justify-center"
          >
            <Text
              class={`text-body ${
                isSelected() ? "text-sidebar-accent-foreground" : conversationUnread(props.projectId) ? "font-medium text-foreground" : "text-sidebar-foreground/85"
              }`}
              style={{ numberOfLines: 1 }}
            >
              {props.name}
            </Text>
          </View>
        </If>
        <If when={props.hasWaiting}>
          <StatusDot tone="waiting" size={6} />
        </If>
        <If when={!props.hasWaiting && conversationUnread(props.projectId)}>
          <StatusDot testID={`unread-${props.projectId}`} tone="accent" size={6} />
        </If>
        <If when={workers().length > 0}>
          <Text class="pr-1.5 font-mono text-note text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{workers().length}</Text>
        </If>
      </ReorderableRow>

      <If when={!folded() && workers().length > 0}>
        <View class="pl-2 gap-0">
          <Each of={workers()} key={(w) => w.id}>
            {(w, idx) => {
              const selected = () => activeTaskTodo()?.id === w().id;
              return (
                <BranchLineRow
                  testID={`worker-row-${w().id}`}
                  isLast={idx() === workers().length - 1}
                  title={withLatinSpaces(w().title)}
                  tone={taskTone(w())}
                  runtime={w().execution?.runtime}
                  active={selected()}
                  onPress={() => openTask(w())}
                  onContextMenu={(e) => openTaskMenu(w(), e)}
                />
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

function GroupHeading(props: { name: string }) {
  const hovered = signal(false);
  const isDefault = () => props.name === DEFAULT_PROJECT_GROUP;
  const openMenu = (at: { x: number; y: number }) => {
    if (isDefault()) return;
    openNativeMenu(
      [
        { label: "重命名分组", symbol: "pencil", onSelect: () => editingName.set({ kind: "group", name: props.name }) },
        { label: "解散分组", symbol: "folder.badge.minus", onSelect: () => dissolveGroup(props.name) },
      ],
      at,
    );
  };
  return (
    <View
      testID={`project-group-${props.name}`}
      canDrop={(value) => reorderDragOf(value, SIDEBAR_PROJECT_DRAG_GROUP) !== null}
      onDrop={(e) => {
        const drag = reorderDragOf(e.value, SIDEBAR_PROJECT_DRAG_GROUP);
        if (drag) moveSidebarProject(drag.id, { group: props.name, beforeId: null });
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onContextMenu={(e) => openMenu(e.pagePosition)}
      class="flex-row items-center justify-between px-2.5 py-1 gap-1 rounded-small data-drag-over:bg-sidebar-accent/55"
    >
      <If
        when={isEditing("group", props.name)}
        else={
          <Button
            testID={`group-fold-${props.name}`}
            onPress={() => toggleGroupFold(props.name)}
            onContextMenu={(e) => openMenu(e.pagePosition)}
            class="flex-1 flex-row items-center gap-1"
          >
            <Text class="text-body text-muted-foreground">{props.name}</Text>
            <FoldChevron open={!foldedGroups()[props.name]} />
          </Button>
        }
      >
        <InlineName testID={`group-name-${props.name}`} label="分组名称" name={props.name} onDone={(typed) => renameGroup(props.name, typed)} />
      </If>
      <If when={isDefault()}>
        <View class={`transition-opacity duration-100 ${hovered() ? "opacity-100" : "opacity-0"}`} testID="new-project-shown">
          <Button
            testID="new-project-btn"
            onPress={() => createProjectOpen.set(true)}
            accessibilityLabel="新建项目"
            class="h-5 w-5 rounded-md items-center justify-center hover:bg-fill"
          >
            <Icon name="plus" size={12} tone="muted" />
          </Button>
        </View>
      </If>
    </View>
  );
}

export function SidebarProjects() {
  const waitingTodos = () => tasksBySection().find((s) => s.id === "needs_input")?.items ?? [];
  const waitingProjectIds = () =>
    new Set(
      waitingTodos()
        .map((t) => t.projectId)
        .filter((id): id is string => Boolean(id)),
    );

  return (
    <Each of={groupedProjects()} key={(g) => g.name}>
      {(group) => {
        const gFolded = () => Boolean(foldedGroups()[group().name]);
        return (
          <View class="gap-0.5">
            <GroupHeading name={group().name} />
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
                <If when={group().projects.length === 0 && groupedProjects().length === 1 && (connectionState() === "connected" || bootstrapData() !== null)}>
                  <EmptyLine testID="sidebar-empty-projects" text="暂无项目" class="px-3 py-2" />
                </If>
              </View>
            </If>
          </View>
        );
      }}
    </Each>
  );
}
