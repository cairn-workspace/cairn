import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { rowDetail, taskTone, withLatinSpaces } from "../lib/task-standing";
import { activeTaskTodo, bootstrapData, tasksBySection } from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { SkeletonRows } from "../ui/loading";
import { BranchLineRow } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { openTask, openTaskMenu } from "../ui/task-menu";
import { FILL } from "../ui/surface-tokens";
import { TopBarScroll } from "../ui/top-bar";

export function TasksTab() {
  const foldedSections = signal<Record<string, boolean>>({ resolved: true });
  const sections = () => tasksBySection();
  const projectName = (id?: string | null) => bootstrapData()?.projects.find((p) => p.id === id)?.name ?? "";

  return (
    <TopBarScroll surface="panel" contentClass="grow px-3 pt-1 pb-6 gap-3">
      <If when={!bootstrapData()}>
        <SkeletonRows label="正在加载任务" />
      </If>
      <If when={bootstrapData() && sections().length === 0}>
        <EmptyState title="还没有任务" detail="在对话里交代一件事，任务会出现在这里。" />
      </If>
      <Each of={sections()} key={(s) => s.id}>
        {(sec) => {
          const isFolded = () => Boolean(foldedSections()[sec().id]);
          const shownItems = () => sec().items;
          return (
            <View class="gap-0.5">
              <Button
                testID={`tasks-section-${sec().id}`}
                onPress={() =>
                  foldedSections.update((prev) => ({ ...prev, [sec().id]: !prev[sec().id] }))
                }
                class={`h-8 self-start flex-row items-center gap-2 rounded-row px-2 ${FILL.idle}`}
              >
                <FoldChevron open={!isFolded()} />
                <Text class="text-body text-muted-foreground">{sec().label}</Text>
                <View class="h-[17px] min-w-[17px] items-center justify-center rounded-full bg-fill-strong px-1.5">
                  <Text class="font-mono text-mini text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{sec().items.length}</Text>
                </View>
              </Button>
              <If when={!isFolded()}>
                <View class="gap-0 pl-2.5">
                  <Each of={shownItems()} key={(t) => t.id}>
                    {(t, idx) => (
                      <BranchLineRow
                        testID={`task-row-${t().id}`}
                        isLast={idx() === shownItems().length - 1}
                        active={activeTaskTodo()?.id === t().id}
                        title={withLatinSpaces(t().title)}
                        subtitle={withLatinSpaces(rowDetail(t(), projectName(t().projectId)))}
                        tone={taskTone(t())}
                        runtime={t().execution?.runtime}
                        onPress={() => openTask(t())}
                        onContextMenu={(e) => openTaskMenu(t(), e)}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </TopBarScroll>
  );
}
