import { View } from "nsh";
import type { CairnArtifact } from "../api/types";
import { pagesNotIn } from "../lib/message-attachments";
import { LivePage } from "./LiveBlocks";
import { ReplyFile } from "./MessageAttachments";

export function TaskPages(props: { items: CairnArtifact[]; replies: () => string[] }) {
  const pages = () => pagesNotIn(props.items, props.replies());
  return (
    <If when={pages().length > 0}>
      <View testID="task-pages" class="w-full gap-2 pr-6">
        <Each of={pages()} key={(page) => page.key}>
          {(page) => (
            <If when={pages().length === 1} else={<ReplyFile part={page()} />}>
              <LivePage part={page()} />
            </If>
          )}
        </Each>
      </View>
    </If>
  );
}
