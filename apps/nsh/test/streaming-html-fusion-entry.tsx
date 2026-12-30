import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AssistantReply, LiveReply } from "../src/features/conversation/ConversationMessageParts";
import { createQuestionSession, QuestionPanel } from "../src/features/conversation/QuestionPanel";
import { artifacts, rightOpen, rightTabs } from "../src/store/app-store";

const mode = signal<"a" | "b1" | "b2" | "c1" | "c2">("a");
const aStep = signal(0);
const widgetClosed = signal(false);

const A_TEXT = "已定位到流式滚动抢夺视口的原因。\n\n核心问题是高度变化时误判仍在底部。<mark>要不要顺手把侧边栏也一起修掉？</mark>\n\n修完后我会补真机录屏验收。";
const aSlice = () => {
  const s = aStep();
  if (s === 0) return A_TEXT.slice(0, A_TEXT.indexOf("</mark>") + 7);
  if (s === 1) return A_TEXT;
  return A_TEXT;
};
const aStreaming = () => aStep() === 0;

artifacts.set([
  { id: "art-page", attachmentId: "att-page", fileName: "full-report.html", seq: 1 },
  { id: "art-inline", attachmentId: "att-inline", fileName: "detail.html", seq: 2 },
]);

const B1_TEXT =
  "排查完成，明细见 [detail.html](attachment:att-inline)（可直接点开预览），完整报告保留卡片形态：\n\n![full-report.html](attachment:team/att-page.html)";

const C1_TEXT =
  "本次回归测试 <Badge tone=\"good\">11/11 通过</Badge> 可以直接合入。\n\n<Card title=\"汇总\">共耗时 <span>1.2 秒</span>，<Badge tone=\"good\">零反弹</Badge> 且无布局抖动。</Card>";

const widgetText = () =>
  widgetClosed()
    ? "实测滚动偏移对比：\n\n```widget 偏移对比\n<div class=\"stack\" style=\"gap:8px\"><div class=\"tile split\"><span>改前反弹</span><b style=\"color:var(--c4)\">463 px</b></div><div class=\"tile split\"><span>改后偏移</span><b style=\"color:var(--c3)\">0 px</b></div></div>\n```"
    : "实测滚动偏移对比：\n\n```widget 偏移对比\n<div class=\"stack\" style=\"gap:8px\"><div class=\"tile split\"><span>改前反弹</span><b style=\"color:var(--c4)\">463 px</b></div>";

const questionSession = createQuestionSession(
  {
    requestId: "ask-fusion",
    status: "pending",
    replaced: false,
    questions: [
      {
        header: "确认方案",
        question: "请先看一下这份对比报告，确认是否按这个方案合入？",
        options: [
          { label: "合入", recommended: true },
          { label: "再调一版" },
        ],
        multiSelect: false,
      },
    ],
    answers: [],
    attachments: [
      { attachmentId: "att-ask-html", key: "k-ask", label: "fusion-report.html", ext: "html" },
    ],
  },
  async () => {},
);

mount(() => (
  <View class="w-[760px] gap-4 bg-background p-6">
    <View class="flex-row gap-2">
      <Button testID="mode-a" onPress={() => mode.set("a")}><Text>A</Text></Button>
      <Button testID="a-next" onPress={() => aStep.update((n) => n + 1)}><Text>a-next</Text></Button>
      <Button testID="mode-b1" onPress={() => mode.set("b1")}><Text>B1</Text></Button>
      <Button testID="mode-b2" onPress={() => mode.set("b2")}><Text>B2</Text></Button>
      <Button testID="mode-c1" onPress={() => mode.set("c1")}><Text>C1</Text></Button>
      <Button testID="mode-c2" onPress={() => mode.set("c2")}><Text>C2</Text></Button>
      <Button testID="widget-close" onPress={() => widgetClosed.set(true)}><Text>widget-close</Text></Button>
    </View>

    <If when={mode() === "a"}>
      <View testID="scene-a" class="gap-2">
        <If when={aStreaming()} else={<AssistantReply text={aSlice()} msgId="msg-a" awaited />}>
          <LiveReply text={aSlice()} />
        </If>
      </View>
    </If>

    <If when={mode() === "b1"}>
      <View testID="scene-b1" class="gap-2">
        <AssistantReply text={B1_TEXT} msgId="msg-b1" />
        <If when={rightOpen() && rightTabs().length > 0}>
          <Text testID="preview-opened">{rightTabs().at(-1)?.title ?? ""}</Text>
        </If>
      </View>
    </If>

    <If when={mode() === "b2"}>
      <View testID="scene-b2" class="gap-2">
        <QuestionPanel session={questionSession} typing={false} live={false} />
        <If when={rightOpen() && rightTabs().length > 0}>
          <Text testID="preview-opened">{rightTabs().at(-1)?.title ?? ""}</Text>
        </If>
      </View>
    </If>

    <If when={mode() === "c1"}>
      <View testID="scene-c1" class="gap-2">
        <AssistantReply text={C1_TEXT} msgId="msg-c1" />
      </View>
    </If>

    <If when={mode() === "c2"}>
      <View testID="scene-c2" class="gap-2">
        <If when={!widgetClosed()} else={<AssistantReply text={widgetText()} msgId="msg-c2" />}>
          <LiveReply text={widgetText()} />
        </If>
      </View>
    </If>
  </View>
));
