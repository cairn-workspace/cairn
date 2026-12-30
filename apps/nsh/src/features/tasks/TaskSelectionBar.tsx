import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import {
  computeTaskSelectionActions,
  partitionSelectedForAction,
  type TaskSelectionAction,
} from "../../lib/task-selection";
import { runBatchTodoAction } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { GlassFill } from "../../ui/glass-fill";
import { Icon } from "../../ui/icons";
import { CONTROL_FILL } from "../../ui/primitives";
import { FILL, SURFACE_PRESETS, surfaceShellClass } from "../../ui/surface-tokens";

const ACTION_META: Record<
  TaskSelectionAction,
  { labelKey: Parameters<typeof t>[0]; testID: string; icon?: "play" | "pause" | "refresh" | "trash"; destructive?: boolean }
> = {
  start: { labelKey: "rightPanel.batchStart", testID: "task-batch-start-btn", icon: "play" },
  stop: { labelKey: "rightPanel.batchStop", testID: "task-batch-stop-btn", icon: "pause" },
  archive: { labelKey: "rightPanel.batchArchive", testID: "task-batch-archive-btn" },
  restore: { labelKey: "rightPanel.batchRestore", testID: "task-batch-restore-btn", icon: "refresh" },
  delete: { labelKey: "rightPanel.batchDelete", testID: "task-batch-delete-btn", icon: "trash", destructive: true },
};

export function TaskSelectionBar(props: { selected: CairnTodo[]; onClear: () => void }) {
  const batchAction = useFallibleAction<TaskSelectionAction>({
    resetOn: () => props.selected.map((todo) => todo.id).join(","),
  });
  const actions = () => computeTaskSelectionActions(props.selected);

  const runAction = async (action: TaskSelectionAction) => {
    const targets = partitionSelectedForAction(props.selected, action);
    if (targets.length === 0) return;
    const ok = await batchAction.run(
      async () => {
        await runBatchTodoAction(
          targets.map((todo) => todo.id),
          action,
        );
      },
      { key: action },
    );
    if (ok) props.onClear();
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
      class={`flex-col gap-1.5 px-3 py-2 bg-panel/85 ${surfaceShellClass("capsule")}`}
    >
      <GlassFill corner={16} frosted />
      <If when={Boolean(batchAction.error())}>
        <InlineError
          compact
          testID="task-selection-error"
          message={batchAction.error() ?? ""}
          onDismiss={batchAction.clearError}
        />
      </If>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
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
                  disabled={batchAction.pending()}
                  onPress={() => void runAction(action())}
                  style={{ borderCurve: "continuous" }}
                  class={`h-7 flex-row items-center gap-1 rounded-full px-2.5 disabled:opacity-45 ${
                    meta().destructive ? `${FILL.idle} bg-destructive/10` : CONTROL_FILL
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
            class={`h-7 w-7 items-center justify-center rounded-full ${FILL.idle}`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        </View>
      </View>
    </View>
  );
}
