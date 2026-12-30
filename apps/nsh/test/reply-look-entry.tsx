import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AssistantReply, LiveReply } from "../src/features/conversation/ConversationMessageParts";

const SAMPLE_REPLY = [
  "Here is a unified answer with Markdown and interactive blocks.",
  "",
  "| Metric | Value |",
  "| --- | ---: |",
  "| Latency | 42 ms |",
  "| Errors | 0 |",
  "",
  "```ts",
  "export const ready = true;",
  "```",
  "",
  "> [!NOTE]",
  "> All answer blocks share a 14 px hairline frame.",
  "",
  "- [x] Markdown checked item",
  "- [ ] Markdown unchecked item",
  "",
  '<Checkbox checked={true} label="Interactive checked item" />',
  '<Checkbox label="Interactive unchecked item" />',
  '<Table columns={["Metric", "Value"]} rows={[["Latency", "42 ms"], ["Errors", "0"]]} />',
  '<LineChart title="Weekly latency" data={[{ label: "Mon", value: 48 }, { label: "Tue", value: 42 }, { label: "Wed", value: 39 }]} />',
  '<BarChart title="Requests by model" data={[{ label: "Claude", value: 120 }, { label: "Gemini", value: 95 }]} />',
].join("\n");

const settled = signal(false);

mount(() => (
  <View class="w-[680px] gap-3 bg-background p-4">
    <Button testID="toggle-settled" onPress={() => settled.update((v) => !v)}>
      <Text>Toggle</Text>
    </Button>
    <View testID="reply-frame" class="w-full">
      <If when={settled()} else={<LiveReply text={SAMPLE_REPLY} />}>
        <AssistantReply text={SAMPLE_REPLY} msgId="reply-look-1" leadsOn />
      </If>
    </View>
  </View>
));
