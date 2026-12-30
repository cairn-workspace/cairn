import { Text, View } from "nsh";
import type { CairnTodo } from "../../api/types";
import type { ThreadReportItem } from "../../lib/reported-tasks";
import { reportedBackHeading } from "../../lib/trace-text";
import { traceLocale } from "../../store/app-store";
import { SentMention } from "../../ui/mention-chip";

export { reportSign } from "../../ui/state-sign";

export function ReportedTaskGroup(props: { reports: ThreadReportItem[]; todos?: readonly CairnTodo[] }) {
  return (
    <View testID="reported-task-group" class="max-w-full flex-row flex-wrap items-center gap-1.5">
      <Text testID="reported-tasks-heading" class="text-[13px] leading-[20px] text-muted-foreground">
        {reportedBackHeading(props.reports.length, traceLocale())}
      </Text>
      <Each of={props.reports} key={(item) => item.todoId}>
        {(item) => (
          <SentMention
            testID={`reported-task-${item().todoId}`}
            mention={{ kind: "todo", id: item().todoId, label: item().title }}
            report={item()}
            todos={props.todos}
          />
        )}
      </Each>
    </View>
  );
}
