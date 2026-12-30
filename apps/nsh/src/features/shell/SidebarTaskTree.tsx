import { computed, Image, signal, Text, View } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { Button } from "nsh/base";
import {
  planSidebarTaskTree,
  resolveUpNextExpanded,
  type UpNextToggleManualState,
} from "../../../../../packages/shared/src/ui-tokens/sidebar-task-tree";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { withLatinSpaces } from "../../lib/task-standing";
import { activeTaskTodo, isTodoManualUnread } from "../../store/app-store";
import { EntityHover } from "../../ui/entity-hover";
import { FoldChevron } from "../../ui/fold-chevron";
import { BranchLineRow, treeConnectorUri } from "../../ui/primitives";
import { FILL } from "../../ui/surface-tokens";

export type SidebarTaskTreeProps = {
  scopeKey: string;
  todos: readonly CairnTodo[];
  variant: "desktop" | "mobile";
  onSelectTask: (todo: CairnTodo) => void;
  onContextMenuTask?: (todo: CairnTodo, e: ContextMenuEvent) => void;
  secondaryInk?: string;
};

export function SidebarTaskTree(props: SidebarTaskTreeProps) {
  const manual = signal<UpNextToggleManualState | null>(null);
  const plan = computed(() => planSidebarTaskTree(props.todos));
  const primary = () => plan().primary;
  const upNext = () => plan().upNext;
  const shouldFoldUpNext = () => plan().foldUpNextByDefault;
  const currentActiveId = () => activeTaskTodo()?.id ?? null;
  const upNextExpanded = computed(() =>
    resolveUpNextExpanded({
      upNextIds: upNext().map((item) => item.id),
      activeTodoId: currentActiveId(),
      manual: manual(),
    }),
  );
  const toggleUpNext = () => {
    manual.set({ activeId: currentActiveId(), expanded: !upNextExpanded() });
  };
  const upNextLabel = () => t("sidebar.upNextCount", { count: upNext().length });
  const hasVisibleRows = () => primary().length > 0 || upNext().length > 0;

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
      <If when={hasVisibleRows()}>
        <View class="gap-0.5 pl-4">
          <Each of={primary()} key={(w) => w.id}>
            {(w) => renderMobileRow(w)}
          </Each>
          <If when={shouldFoldUpNext()}>
            <Button
              testID={`sidebar-up-next-toggle-${props.scopeKey}`}
              accessibilityLabel={upNextLabel()}
              onPress={toggleUpNext}
              class="min-h-[44px] flex-row items-center justify-between gap-2 rounded-[12px] px-3 active:bg-foreground/[0.06]"
            >
              <Text
                class="min-w-0 flex-1 text-[13px] font-medium tabular-nums"
                style={{ color: props.secondaryInk, numberOfLines: 1 }}
              >
                {upNextLabel()}
              </Text>
              <FoldChevron open={upNextExpanded()} size={16} />
            </Button>
          </If>
          <If when={upNextExpanded()}>
            <Each of={upNext()} key={(w) => w.id}>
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
    <If when={hasVisibleRows()}>
      <View class="pl-2 gap-0">
        <Each of={primary()} key={(w) => w.id}>
          {(w, idx) => renderDesktopRow(w, () => idx() === primary().length - 1 && upNext().length === 0)}
        </Each>
        <If when={shouldFoldUpNext()}>
          <View class="flex-row items-center pl-1">
            <Image src={treeConnectorUri(!upNextExpanded(), 28)} style={{ width: 20, height: 28 }} />
            <Button
              testID={`sidebar-up-next-toggle-${props.scopeKey}`}
              accessibilityLabel={upNextLabel()}
              onPress={toggleUpNext}
              class="h-7 flex-1 min-w-0 flex-row items-center gap-1.5 rounded-[8px] pl-1.5 pr-2 hover:bg-foreground/[0.055]"
            >
              <FoldChevron open={upNextExpanded()} size={12} />
              <Text
                class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
              >
                {upNextLabel()}
              </Text>
            </Button>
          </View>
        </If>
        <If when={upNextExpanded()}>
          <Each of={upNext()} key={(w) => w.id}>
            {(w, idx) => renderDesktopRow(w, () => idx() === upNext().length - 1)}
          </Each>
        </If>
      </View>
    </If>
  );
}
