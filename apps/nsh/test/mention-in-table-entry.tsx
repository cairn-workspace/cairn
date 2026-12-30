import { mount, View } from "nsh";
import { AssistantReply } from "../src/features/conversation/ConversationMessageParts";

const TASK = "[排查 get_runtime_info 与 create_project 未挂载日志以及相关的所有服务端配置](todo:t-long)";

mount(() => (
  <View testID="reply-frame" class="w-[480px] bg-background">
    <AssistantReply text={`| 类别 | 项目 | 结果 |\n|---|---|---|\n| 任务 | inspect | 通过（读取 ${TASK}） |`} msgId="a" />
  </View>
));
