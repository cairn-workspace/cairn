import { View } from "nsh";
import type { CairnTodo } from "../../api/types";
import type { TaskOrigin } from "../../lib/task-origin";
import { coordinatorFallbackTitle } from "../../lib/trace-text";
import { selectView, traceLocale } from "../../store/app-store";
import { UserBubble } from "../conversation/MessageAttachments";
import { TaskBeforeLog } from "./TaskBeforeLog";
import { CheckoutBranchRow, traceText } from "../conversation/WorkTrace";

export function coordinatorOriginProps(
  origin: TaskOrigin | null | undefined,
  options?: { isFirst?: boolean },
) {
  return {
    label: traceText().fromConversation(
      origin?.title ?? coordinatorFallbackTitle(traceLocale()),
    ),
    testID: options?.isFirst ? "task-origin-link" : "coordinator-message-origin",
    onPress: origin ? () => selectView(origin.view) : undefined,
  };
}

export function taskOriginProps(origin: TaskOrigin | null) {
  if (!origin) return null;
  return coordinatorOriginProps(origin, { isFirst: true });
}

export function TaskFirstRequestMeta(props: {
  branch: () => string | null;
  show: () => boolean;
}) {
  return (
    <If when={props.show() ? props.branch() : null}>{(branch) => <CheckoutBranchRow branch={branch()} />}</If>
  );
}

export function TaskBranchAndPending(props: {
  branch: () => string | null;
  hasUser: () => boolean;
  pending: () => { id: string; text: string }[];
}) {
  return (
    <>
      <If when={!props.hasUser() ? props.branch() : null}>
        {(branch) => <CheckoutBranchRow branch={branch()} />}
      </If>
      <Each of={props.pending()} key={(p) => p.id}>
        {(p) => (
          <View class="items-end">
            <UserBubble text={p().text} />
          </View>
        )}
      </Each>
    </>
  );
}

export function TaskBeforeLogSection(props: {
  show: () => boolean;
  request: () => string;
  origin: () => TaskOrigin | null;
  todo: () => CairnTodo | null | undefined;
}) {
  return (
    <If when={props.show()}>
      <View testID="task-before-log" class="w-full gap-6">
        <If when={props.request()}>
          {(request) => (
            <View class="w-full items-end">
              <UserBubble text={request()} at={props.todo()?.lastRunAt} origin={taskOriginProps(props.origin())} />
            </View>
          )}
        </If>
        <If when={props.todo()}>{(todo) => <TaskBeforeLog todo={todo()} />}</If>
      </View>
    </If>
  );
}

export function QueuedOarInputsList<T extends { clientMessageId: string; text: string; at?: number }>(props: {
  items: () => T[];
  onSendNow: (item: T) => void;
  onWithdraw: (id: string) => void;
}) {
  return (
    <If when={props.items().length > 0}>
      <View class="w-full gap-4">
        <Each of={props.items()} key={(q) => q.clientMessageId}>
          {(q) => (
            <View class="items-end">
              <UserBubble
                text={q().text}
                at={q().at}
                queued
                queuedId={q().clientMessageId}
                onSendNow={() => props.onSendNow(q())}
                onWithdraw={() => props.onWithdraw(q().clientMessageId)}
              />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
