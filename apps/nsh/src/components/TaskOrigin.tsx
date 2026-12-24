import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { ActiveView, CairnTodo } from "../api/types";
import { withLatinSpaces } from "../lib/task-standing";
import { activeRightTabObj, activeTaskTodo, activeView, conversationName, rightExpanded, selectView, sidebarOpen, startedIn, toggleRightExpanded, traceLocale } from "../store/app-store";
import { sameView } from "../store/app-store/state";
import { Icon } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";
import { COLLAPSED_ACTIONS_RIGHT } from "./Sidebar";
import { traceText } from "./WorkTrace";

const ONE_LINE = { numberOfLines: 1 } as const;

function goUpTo(view: ActiveView) {
  selectView(view);
  if (rightExpanded()) toggleRightExpanded();
}

export function TaskOrigin(props: { todo: CairnTodo }) {
  const from = () => startedIn(props.todo);
  const beside = (view: ActiveView) => !rightExpanded() && sameView(activeView(), view);
  return (
    <If when={from()}>
      {(view) => (
        <Button
          testID="task-origin"
          disabled={beside(view())}
          onPress={() => goUpTo(view())}
          class="group flex-row items-center gap-1.5 self-end pr-1.5"
        >
          <Icon name="message" size={12} tone="muted" />
          <Text
            class={`text-note text-muted-foreground transition-colors duration-150 ${beside(view()) ? "" : "group-hover:text-foreground"}`}
            style={ONE_LINE}
          >
            {traceText().from(conversationName(view()))}
          </Text>
        </Button>
      )}
    </If>
  );
}

export function CheckoutRow(props: { branch: string }) {
  return (
    <View testID="task-checkout" class="max-w-full flex-row items-center gap-2">
      <Icon name="git-branch" size={16} tone="muted" />
      <Text class="shrink-0 text-read text-muted-foreground">{traceText().workingDirectory}</Text>
      <Text class="shrink text-read text-muted-foreground/70" style={ONE_LINE}>
        {props.branch}
      </Text>
    </View>
  );
}

export function PanelBreadcrumb() {
  const todo = () => activeTaskTodo();
  const parent = (): ActiveView => {
    const task = todo();
    return (task && startedIn(task)) ?? activeView();
  };
  const here = () => todo()?.title ?? activeRightTabObj()?.title ?? "";
  return (
    <View
      testID="panel-breadcrumb"
      class="h-full min-w-0 flex-row items-center gap-1 pr-3"
      style={{ paddingLeft: sidebarOpen() ? 12 : COLLAPSED_ACTIONS_RIGHT + 8 }}
    >
      <Button
        testID="breadcrumb-parent"
        accessibilityLabel={`${traceLocale() === "zh" ? "回到" : "Back to"} ${conversationName(parent())}`}
        onPress={() => goUpTo(parent())}
        style={{ borderCurve: "continuous" }}
        class={`h-7 max-w-[200px] shrink-0 flex-row items-center gap-1.5 rounded-small px-2 ${FILL.press}`}
      >
        <Icon name="message" size={16} tone="fg" />
        <Text class="min-w-0 shrink text-lead text-foreground" style={ONE_LINE}>
          {conversationName(parent())}
        </Text>
      </Button>
      <Icon name="chevron-right" size={12} tone="muted" />
      <Text testID="breadcrumb-here" class="min-w-0 shrink px-1 text-lead text-muted-foreground" style={ONE_LINE}>
        {withLatinSpaces(here())}
      </Text>
    </View>
  );
}
