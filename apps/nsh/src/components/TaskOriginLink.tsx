import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { TaskOrigin } from "../lib/task-origin";
import { selectView } from "../store/app-store";
import { Icon } from "../ui/icons";
import { traceText } from "./WorkTrace";

export function TaskOriginLink(props: { origin: TaskOrigin }) {
  return (
    <View class="items-end pt-1">
      <Button
        testID="task-origin-link"
        onPress={() => selectView(props.origin.view)}
        class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        <Icon name="arrow-left" size={12} tone="muted" />
        <Text class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {traceText().fromConversation(props.origin.title)}
        </Text>
      </Button>
    </View>
  );
}
