import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import {
  computeTaskSelectionActions,
  partitionSelectedForAction,
  type TaskSelectionAction,
} from "../../lib/task-selection";
import { runBatchTodoAction } from "../../store/app-store";
import { GlassFill } from "../../ui/glass-fill";
import { Icon } from "../../ui/icons";
import { HOVER_FADE, SURFACE_PRESETS, surfaceShellClass } from "../../ui/surface-tokens";

const ACTION_META: Record<
  TaskSelectionAction,
  { labelKey: string; testID: string; icon?: "play" | "pause" | "refresh" | "trash"; destructive?: boolean }
> = {
  start: { labelKey: "rightPanel.batchStart", testID: "task-batch-start-btn", icon: "play" },
  stop: { labelKey: "rightPanel.batchStop", testID: "task-batch-stop-btn", icon: "pause" },
  archive: { labelKey: "rightPanel.batchArchive", testID: "task-batch-archive-btn" },
  restore: { labelKey: "rightPanel.batchRestore", testID: "task-batch-restore-btn", icon: "refresh" },
  delete: { labelKey: "rightPanel.batchDelete", testID: "task-batch-delete-btn", icon: "trash", destructive: true },
};

export function TaskSelectionBar(props: { selected: CairnTodo[]; onClear: () => void }) {
  const busy = signal(false);
  const actions = () => computeTaskSelectionActions(props.selected);

  const runAction = async (action: TaskSelectionAction) => {
    if (busy()) return;
    const targets = partitionSelectedForAction(props.selected, action);
    if (targets.length === 0) return;
    busy.set(true);
    try {
      await runBatchTodoAction(
        targets.map((todo) => todo.id),
        action,
      );
      props.onClear();
    } finally {
      busy.set(false);
    }
  };

  return (
    <View
      testID="task-selection-bar"
      style={{
        ...SURFACE_PRESETS.capsule,
        position: "absolute",
        left: 12,
        right: 12,
        bottom: 12,
        borderRadius: 16,
        borderCurve: "continuous",
      }}
      class={`flex-row flex-wrap items-center justify-between gap-2 px-3 py-2 bg-panel/85 ${surfaceShellClass("capsule")}`}
    >
      <GlassFill corner={16} frosted />
      <View class="flex-row items-center gap-1.5">
        <Text
          testID="task-selection-count"
          class="text-[12px] font-medium text-foreground/85"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {t("rightPanel.selectedCount", { count: props.selected.length })}
        </Text>
      </View>
      <View class="flex-row flex-wrap items-center gap-1">
        <Each of={actions()} key={(a) => a}>
          {(action) => {
            const meta = () => ACTION_META[action()];
            return (
              <Button
                testID={meta().testID}
                disabled={busy()}
                onPress={() => void runAction(action())}
                style={{ borderCurve: "continuous" }}
                class={`h-7 flex-row items-center gap-1 rounded-full px-2.5 disabled:opacity-45 ${HOVER_FADE} ${
                  meta().destructive
                    ? "bg-destructive/12 hover:bg-destructive/20 active:bg-destructive/28"
                    : "bg-foreground/[0.08] hover:bg-foreground/[0.14] active:bg-foreground/[0.2]"
                }`}
              >
                <If when={meta().icon}>
                  {(iconName) => (
                    <Icon name={iconName()} size={12} tone={meta().destructive ? "error" : "fg"} />
                  )}
                </If>
                <Text
                  class={`text-[12px] font-medium ${
                    meta().destructive ? "text-destructive" : "text-foreground/90"
                  }`}
                >
                  {t(meta().labelKey)}
                </Text>
              </Button>
            );
          }}
        </Each>
        <Button
          testID="task-batch-clear-btn"
          accessibilityLabel={t("rightPanel.clearSelection")}
          onPress={props.onClear}
          class={`h-7 w-7 items-center justify-center rounded-full ${HOVER_FADE} hover:bg-foreground/[0.1] active:bg-foreground/[0.16]`}
        >
          <Icon name="close" size={13} tone="muted" />
        </Button>
      </View>
    </View>
  );
}
