import { Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CairnTodo } from "../api/types";
import type { TaskOrigin } from "../lib/task-origin";
import { selectView } from "../store/app-store";
import { Icon } from "../ui/icons";
import { UserBubble } from "./MessageAttachments";
import { TaskBeforeLog } from "./TaskBeforeLog";
import { CheckoutBranchRow, traceText } from "./WorkTrace";

export function TaskOriginLink(props: { origin: TaskOrigin }) {
  return (
    <View class="items-end pt-1">
      <Button
        testID="task-origin-link"
        onPress={() => selectView(props.origin.view)}
        class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        <Icon name="arrow-left" size={12} tone="muted" />
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {traceText().fromConversation(props.origin.title)}
        </Text>
      </Button>
    </View>
  );
}

export function TaskFirstRequestMeta(props: {
  origin: () => TaskOrigin | null;
  branch: () => string | null;
  show: () => boolean;
  hideOrigin?: () => boolean;
}) {
  return (
    <>
      <If when={props.show() && !props.hideOrigin?.() ? props.origin() : null}>{(origin) => <TaskOriginLink origin={origin()} />}</If>
      <If when={props.show() ? props.branch() : null}>{(branch) => <CheckoutBranchRow branch={branch()} />}</If>
    </>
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
            <View class="w-full items-end gap-1">
              <UserBubble text={request()} />
              <If when={props.origin()}>{(origin) => <TaskOriginLink origin={origin()} />}</If>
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
  );
}
