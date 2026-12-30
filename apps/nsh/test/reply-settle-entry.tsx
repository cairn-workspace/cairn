import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AssistantReply, LiveReply } from "../src/features/conversation/ConversationMessageParts";

const REPLIES = [
  "一行短回复。",
  "可以，这一段没有任何格式，但是比较长，会在这个宽度里折成两行，用来看每一行写完以后是不是还在原来的位置上。\n第二段另起一行。",
  "可以，这一段没有任何格式。\n\n中间空了一行。",
  "登录跳转只动了两处：\n\n1. 登录成功后带上**原来的地址**\n2. 地址不在本站时回到首页\n\n你看一眼就能合并。",
];

const at = signal(0);
const finished = signal(false);

mount(() => (
  <View class="w-[640px] gap-3 p-4">
    <Button testID="next" onPress={() => at.update((now) => now + 1)}><Text>下一条</Text></Button>
    <Button testID="toggle" onPress={() => finished.update((now) => !now)}><Text>切换</Text></Button>
    <View testID="reply">
      <If when={finished()} else={<LiveReply text={REPLIES[at()] ?? ""} />}>
        <AssistantReply text={REPLIES[at()] ?? ""} msgId={`m${at()}`} leadsOn />
      </If>
    </View>
  </View>
));
