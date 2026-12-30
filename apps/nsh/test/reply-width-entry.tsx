import { mount, View } from "nsh";
import { ConversationPane } from "../src/features/conversation/ConversationPane";
import { liveStreamText, messages } from "../src/store/app-store/state";

messages.set([{ id: "m1", role: "assistant", content: "写完的一条回复。", createdAt: 1_797_000_000_000 }] as never);
liveStreamText.set("还在写的一条回复。");

mount(() => (
  <View class="w-[1000px] h-[700px]">
    <ConversationPane />
  </View>
));
