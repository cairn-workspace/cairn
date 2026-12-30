import { batch, mount, View } from "nsh";
import { Button } from "nsh/base";
import { ConversationPane } from "../src/features/conversation/ConversationPane";
import {
  applyIncomingStreamMessage,
  LOCAL_PARTIAL_PREFIX,
  reconcileFetchedSnapshot,
} from "../src/lib/thread-ledger";
import {
  activeRun,
  activeView,
  bootstrapData,
  connectionState,
  liveActivity,
  liveStreamText,
  liveStreamThinking,
  messages,
  messagesLoading,
} from "../src/store/app-store/state";

const T0 = 1_790_000_010_000;
const ESSAY_PARTIAL =
  "春天来了，微风轻轻拂过湖面，泛起层层涟漪。公园里的柳树抽出了嫩绿的新芽，远处的山坡上开满了金黄的油菜花。孩子们在草地上奔跑欢笑，风筝在蔚蓝的天空中越飞越高。空气里弥漫着泥土和青草的芬芳，一切都充满了生机与希望。";

const seedBootstrap = (running: boolean) => {
  bootstrapData.set({
    teamId: "team-demo",
    user: { id: "u1", name: "Ian", locale: "zh-CN" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
    todos: [],
    chiefThreads: [
      {
        id: "coord-1",
        projectId: null,
        title: "Coordinator",
        activeRun: running ? { phase: "chief" } : null,
        pending: [],
      },
    ],
    coordinatorChief: { threadId: "coord-1", chief: { chief: { id: "coord-1" } } },
  });
  activeView.set({ kind: "coordinator" });
  connectionState.set("connected");
  messagesLoading.set(false);
  liveStreamThinking.set(false);
  liveActivity.set("");
};

const showInterruptActive = () => {
  batch(() => {
    seedBootstrap(true);
    activeRun.set({ phase: "chief" });
    const base = [
      { id: "m-u1", role: "user", content: "请写一篇300字的春天作文", createdAt: T0 },
      { id: `${LOCAL_PARTIAL_PREFIX}cid-2`, role: "assistant", content: [{ type: "text", text: ESSAY_PARTIAL }], createdAt: T0 + 199 },
      { id: "local-cid-2", role: "user", content: "测试", clientMessageId: "cid-2", createdAt: T0 + 200 },
    ];
    const afterSeal = applyIncomingStreamMessage(base, {
      id: "chief-msg-steer-1",
      role: "assistant",
      content: [{ type: "text", text: ESSAY_PARTIAL }],
      createdAt: T0 + 199,
    });
    messages.set(afterSeal);
    liveStreamText.set("收到你的「测试」，我已立即停下上面的作文。");
  });
};

const showInterruptSettled = () => {
  batch(() => {
    seedBootstrap(false);
    activeRun.set(null);
    liveStreamText.set("");
    const serverSnapshot = [
      { id: "m-u1", role: "user", content: "请写一篇300字的春天作文", createdAt: T0 },
      { id: "chief-msg-steer-1", role: "assistant", content: [{ type: "text", text: ESSAY_PARTIAL }], createdAt: T0 + 199 },
      { id: "m-u2", role: "user", content: "测试", clientMessageId: "cid-2", createdAt: T0 + 201 },
      { id: "m-a2", role: "assistant", content: [{ type: "text", text: "收到你的「测试」，我已立即停下上面的作文。" }], createdAt: T0 + 300 },
    ];
    messages.set(
      reconcileFetchedSnapshot(messages(), serverSnapshot, [], {
        pageSize: 50,
        fetchStartedAt: T0 + 500,
        lastLiveWriteAt: T0 + 201,
      }),
    );
  });
};

const showDoubleSendSingleReply = () => {
  batch(() => {
    seedBootstrap(false);
    activeRun.set(null);
    liveStreamText.set("");
    messages.set([
      { id: "m-d1", role: "user", content: "测试", createdAt: T0 + 1000 },
      { id: "m-d2", role: "user", content: "测试", createdAt: T0 + 1500 },
      {
        id: "m-d-reply",
        role: "assistant",
        content: [{ type: "text", text: "收到你连续发的两条「测试」，这里合并成一条回复统一回应你。" }],
        createdAt: T0 + 3000,
      },
    ]);
  });
};

showInterruptActive();

mount(() => (
  <View class="flex-1 bg-background">
    <ConversationPane />
    <View class="absolute top-0 left-0 flex-row opacity-0">
      <Button testID="stage-interrupt-active" onPress={showInterruptActive} class="h-1 w-1" />
      <Button testID="stage-interrupt-settled" onPress={showInterruptSettled} class="h-1 w-1" />
      <Button testID="stage-double-send" onPress={showDoubleSendSingleReply} class="h-1 w-1" />
    </View>
  </View>
));
