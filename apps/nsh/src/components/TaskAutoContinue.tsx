import { signal, Text } from "nsh";
import type { CairnTodo } from "../api/types";
import { autoContinueSentence, continuesByItself } from "../lib/task-standing";
import { chooseAutoContinue } from "../store/app-store";
import { DividerAction, EventDivider } from "../ui/event-divider";

export function TaskAutoContinue(props: { todo: CairnTodo }) {
  const saving = signal(false);
  const wait = () => props.todo.quotaWait;
  const toggle = async (on: boolean) => {
    saving.set(true);
    await chooseAutoContinue(props.todo.id, on);
    saving.set(false);
  };
  return (
    <If when={wait()}>
      {(held) => (
        <EventDivider testID="task-auto-continue">
          <Text class="shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {autoContinueSentence(held())}
          </Text>
          <DividerAction
            testID="task-auto-continue-toggle"
            label={continuesByItself(held()) ? "取消自动继续" : "恢复后自动继续"}
            disabled={saving()}
            onPress={() => void toggle(!continuesByItself(held()))}
          />
        </EventDivider>
      )}
    </If>
  );
}
