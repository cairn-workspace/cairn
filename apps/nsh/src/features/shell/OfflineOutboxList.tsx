import { View } from "nsh";
import type { OfflineOutboxItem } from "../../lib/offline-outbox";
import { UserBubble } from "../conversation/MessageAttachments";

export function OfflineOutboxList(props: {
  items: () => OfflineOutboxItem[];
  onRetry: (clientMessageId: string) => void;
  onWithdraw: (clientMessageId: string) => void;
}) {
  return (
    <If when={props.items().length > 0}>
      <View class="w-full gap-4">
        <Each of={props.items()} key={(item: OfflineOutboxItem) => item.clientMessageId}>
          {(item: () => OfflineOutboxItem) => (
            <View class="w-full items-end">
              <UserBubble
                text={item().content}
                at={item().createdAt}
                queuedId={item().clientMessageId}
                offlineStatus={item().status}
                offlineError={item().error ?? null}
                onRetry={() => props.onRetry(item().clientMessageId)}
                onWithdraw={() => props.onWithdraw(item().clientMessageId)}
              />
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
