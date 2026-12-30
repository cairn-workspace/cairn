import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AssistantReply, LiveReply } from "../src/features/conversation/ConversationMessageParts";
import { readableReply } from "../src/lib/reply-ui/readable";

const PARTS = [
  `按 7 个算：

<script>
const [n, setN] = useState(7);
const grams = (g) => Math.round((g * n) / 3);
</script>
<Card title="贝果配方">
  <Slider label="做几个" value={n} min={1} max={24} onChange={setN} />
  <Counter label="微调" value={n} min={1} max={24} onChange={setN} />
`,
  `  <Table columns={["材料", "用量"]} rows={[["面粉", \`\${grams(225)} g\`]]} />
</Card>

`,
  `一共 {n} 个。

<Tabs><Tab label="烤箱">220 度</Tab><Tab label="空气炸锅">180 度</Tab></Tabs>
<Steps><Step title="揉面">揉 10 分钟</Step><Step title="发酵">发 1 小时</Step></Steps>
<Checkbox label="买酵母" />
<Diff before="周二开放" after="周四开放" />
<Row justify="between">
  <Row gap="small">
    <Button variant="ghost" size="small" icon="copy" onClick={() => cairn.copy(n + " 个贝果")}>复制</Button>
    <Button variant="ghost" size="small" icon="file" onClick={() => cairn.toast("打开配方 (" + n + ")", "info")}>查看文件</Button>
  </Row>
  <Row justify="end" gap="small">
    <Button variant="ghost" onClick={() => setN(7)}>重置</Button>
    <Button onClick={() => cairn.draft("按 " + n + " 个换成全麦")}>填入草稿</Button>
    <Button variant="primary" onClick={() => cairn.toast("已发送 " + n + " 个", "ok")}>直接发送</Button>
  </Row>
</Row>
`,
];

const step = signal(1);
const other = signal(false);
const held = signal(false);
const finished = signal(false);
const text = () => other() ? "按 7 个算：\n\n<Steps><Step title=\"一\">开火</Step><Step title=\"二\">关火</Step></Steps>" : PARTS.slice(0, step()).join("");

mount(() => (
  <View class="w-[640px] gap-3 p-4">
    <Button testID="grow" onPress={() => step.update((now) => now + 1)}><Text>grow</Text></Button>
    <Button testID="finish" onPress={() => finished.set(true)}><Text>finish</Text></Button>
    <Button testID="other" onPress={() => other.set(true)}><Text>other</Text></Button>
    <If when={finished()} else={<LiveReply text={text()} onTouch={() => held.set(true)} />}>
      <AssistantReply text={text()} msgId="m1" />
    </If>
    <If when={held()}><Text testID="held">held</Text></If>
    <Text testID="readable">{readableReply(text())}</Text>
  </View>
));
