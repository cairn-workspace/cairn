import { computed, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { AgentTodoItem, AgentTodoState } from "../api/types";
import { t } from "../i18n";
import { summarizeAgentTodo } from "../lib/agent-todo";
import { Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";

function itemGlyph(state: AgentTodoState): "check-circle" | "clock" | "list-checks" {
  if (state === "done") return "check-circle";
  if (state === "doing") return "list-checks";
  return "clock";
}

function itemIconTone(state: AgentTodoState): "running" | "muted" {
  return state === "doing" ? "running" : "muted";
}

function itemStateLabel(state: AgentTodoState): string {
  if (state === "done") return t("agentTodo.state.done");
  if (state === "doing") return t("agentTodo.state.doing");
  return t("agentTodo.state.todo");
}

export function AgentTodoChecklist(props: {
  items: readonly AgentTodoItem[];
  testID?: string;
  defaultExpanded?: boolean;
}) {
  const expanded = signal(props.defaultExpanded ?? true);
  const summary = computed(() => summarizeAgentTodo(props.items));
  const collapsedActive = computed(() => (!expanded() ? summary().activeItem : null));
  const prefix = () => props.testID ?? "agent-todo";

  return (
    <If when={props.items.length > 0}>
      <View
        testID={prefix()}
        style={CARD_ROW.shape}
        class={`w-full overflow-hidden ${CARD_ROW.fill} ${CARD_ROW.rim}`}
      >
        <Button
          testID={`${prefix()}-toggle`}
          accessibilityLabel={expanded() ? t("agentTodo.collapse") : t("agentTodo.expand")}
          onPress={() => expanded.update((v) => !v)}
          class="w-full flex-row items-center gap-2 px-3 py-2"
        >
          <Icon
            name="list-checks"
            size={16}
            tone={summary().activeItem ? "running" : "muted"}
          />
          <Text
            testID={`${prefix()}-title`}
            class="shrink-0 text-[12px] font-semibold text-foreground"
          >
            {t("agentTodo.title")}
          </Text>
          <If when={collapsedActive()}>
            {(active) => (
              <Text
                testID={`${prefix()}-collapsed-active`}
                class="min-w-0 flex-1 truncate text-[12px] text-foreground/80"
              >
                {active().text}
              </Text>
            )}
          </If>
          <If when={!collapsedActive()}>
            <View class="min-w-0 flex-1" />
          </If>
          <Text
            testID={`${prefix()}-progress`}
            class="shrink-0 text-[11px] font-medium text-muted-foreground"
          >
            {t("agentTodo.progress", { done: summary().done, total: summary().total })}
          </Text>
          <Icon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={12}
            tone="muted"
          />
        </Button>
        <If when={expanded()}>
          <View
            testID={`${prefix()}-list`}
            class="gap-1 border-t border-foreground/[0.06] px-2.5 pb-2.5 pt-1.5"
          >
            {props.items.map((item, index) => {
              const isDoing = item.state === "doing";
              const isDone = item.state === "done";
              return (
                <View
                  testID={`${prefix()}-item-${index}`}
                  style={isDoing ? { borderRadius: 8, borderCurve: "continuous" } : undefined}
                  class={`flex-row items-center gap-2 px-1.5 py-1 ${
                    isDoing ? "bg-foreground/[0.06]" : ""
                  }`}
                >
                  <View class="h-[16px] shrink-0 justify-center">
                    <Icon
                      name={itemGlyph(item.state)}
                      size={12}
                      tone={itemIconTone(item.state)}
                    />
                  </View>
                  <Text
                    testID={`${prefix()}-item-text-${index}`}
                    class={`min-w-0 flex-1 text-[12px] leading-[16px] ${
                      isDoing
                        ? "font-medium text-foreground"
                        : isDone
                          ? "text-muted-foreground"
                          : "text-foreground/80"
                    }`}
                  >
                    {item.text}
                  </Text>
                  <Text
                    testID={`${prefix()}-item-state-${index}`}
                    class={`shrink-0 text-[11px] ${
                      isDoing
                        ? "font-semibold text-accent"
                        : "text-muted-foreground"
                    }`}
                  >
                    {itemStateLabel(item.state)}
                  </Text>
                </View>
              );
            })}
          </View>
        </If>
      </View>
    </If>
  );
}
