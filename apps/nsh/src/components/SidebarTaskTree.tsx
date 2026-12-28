import { Image, signal, Text, View } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { Button } from "nsh/base";
import {
  type CompletedToggleManualState,
  partitionSidebarTodos,
  resolveCompletedExpanded,
} from "../../../../packages/shared/src/sidebar-task-tree";
import type { CairnTodo } from "../api/types";
import { t } from "../i18n";
import { withLatinSpaces } from "../lib/task-standing";
import { activeTaskTodo, isTodoManualUnread } from "../store/app-store";
import { EntityHover } from "../ui/entity-hover";
import { FoldChevron } from "../ui/fold-chevron";
import { BranchLineRow, treeConnectorUri } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";

export type SidebarTaskTreeProps = {
  scopeKey: string;
  todos: readonly CairnTodo[];
  variant: "desktop" | "mobile";
  onSelectTask: (todo: CairnTodo) => void;
  onContextMenuTask?: (todo: CairnTodo, e: ContextMenuEvent) => void;
  secondaryInk?: string;
};

export function SidebarTaskTree(props: SidebarTaskTreeProps) {
  const manual = signal<CompletedToggleManualState | null>(null);
  const partitioned = () => partitionSidebarTodos(props.todos);
  const active = () => partitioned().active;
  const completed = () => partitioned().completed;
  const currentActiveId = () => activeTaskTodo()?.id ?? null;
  const expanded = () =>
    resolveCompletedExpanded({
      completedIds: completed().map((item) => item.id),
      activeTodoId: currentActiveId(),
      manual: manual(),
    });
  const toggleCompleted = () => {
    manual.set({ activeId: currentActiveId(), expanded: !expanded() });
  };
  const completedLabel = () => t("sidebar.completedCount", { count: completed().length });

  const renderMobileRow = (w: () => CairnTodo) => {
    const selected = () => activeTaskTodo()?.id === w().id;
    return (
      <Button
        testID={`phone-drawer-worker-${w().id}`}
        accessibilityLabel={w().title}
        onPress={() => props.onSelectTask(w())}
        class={`min-h-[44px] flex-row items-center gap-2 rounded-[12px] px-3 ${
          selected() ? FILL.selected : FILL.idle
        }`}
      >
        <Text class="min-w-0 flex-1 text-[14px]" style={{ color: props.secondaryInk, numberOfLines: 1 }}>
          {withLatinSpaces(w().title)}
        </Text>
      </Button>
    );
  };

  if (props.variant === "mobile") {
    return (
      <If when={props.todos.length > 0}>
        <View class="gap-0.5 pl-4">
          <Each of={active()} key={(w) => w.id}>
            {(w) => renderMobileRow(w)}
          </Each>
          <If when={completed().length > 0}>
            <Button
              testID={`sidebar-completed-toggle-${props.scopeKey}`}
              accessibilityLabel={completedLabel()}
              onPress={toggleCompleted}
              class="min-h-[44px] flex-row items-center justify-between gap-2 rounded-[12px] px-3 active:bg-foreground/[0.06]"
            >
              <Text
                class="min-w-0 flex-1 text-[13px] font-medium tabular-nums"
                style={{ color: props.secondaryInk, numberOfLines: 1 }}
              >
                {completedLabel()}
              </Text>
              <FoldChevron open={expanded()} size={16} />
            </Button>
          </If>
          <If when={expanded()}>
            <Each of={completed()} key={(w) => w.id}>
              {(w) => renderMobileRow(w)}
            </Each>
          </If>
        </View>
      </If>
    );
  }

  const renderDesktopRow = (w: () => CairnTodo, isLast: () => boolean) => (
    <EntityHover entity={{ kind: "todo", id: w().id, label: w().title }} placement="right">
      <BranchLineRow
        todo={w()}
        testID={`worker-row-${w().id}`}
        isLast={isLast()}
        title={withLatinSpaces(w().title)}
        active={activeTaskTodo()?.id === w().id}
        unread={isTodoManualUnread(w().id)}
        unreadTestID={`worker-unread-dot-${w().id}`}
        onPress={() => props.onSelectTask(w())}
        onContextMenu={props.onContextMenuTask ? (e) => props.onContextMenuTask!(w(), e) : undefined}
      />
    </EntityHover>
  );

  return (
    <If when={props.todos.length > 0}>
      <View class="pl-2 gap-0">
        <Each of={active()} key={(w) => w.id}>
          {(w, idx) => renderDesktopRow(w, () => idx() === active().length - 1 && completed().length === 0)}
        </Each>
        <If when={completed().length > 0}>
          <View class="flex-row items-center pl-1">
            <Image src={treeConnectorUri(!expanded(), 28)} style={{ width: 20, height: 28 }} />
            <Button
              testID={`sidebar-completed-toggle-${props.scopeKey}`}
              accessibilityLabel={completedLabel()}
              onPress={toggleCompleted}
              class="h-7 flex-1 min-w-0 flex-row items-center gap-1.5 rounded-[8px] pl-1.5 pr-2 hover:bg-foreground/[0.055]"
            >
              <FoldChevron open={expanded()} size={12} />
              <Text
                class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
              >
                {completedLabel()}
              </Text>
            </Button>
          </View>
        </If>
        <If when={expanded()}>
          <Each of={completed()} key={(w) => w.id}>
            {(w, idx) => renderDesktopRow(w, () => idx() === completed().length - 1)}
          </Each>
        </If>
      </View>
    </If>
  );
}
