import { View } from "nsh";
import { ConversationPane } from "../components/ConversationPane";
import { footRoom } from "../lib/phone";
import { phoneRootTab } from "../store/app-store";
import { phoneCanvasStyle } from "../ui/surface-tokens";
import { PHONE_DOCK_GAP_PX, PHONE_DOCK_PX } from "./PhoneTabDock";
import { PhoneTabs } from "./PhoneTabs";
import { PhoneTasks } from "./PhoneTasks";

export function PhoneHome() {
  const tab = () => phoneRootTab();
  const dockFoot = () => PHONE_DOCK_PX + Math.max(PHONE_DOCK_GAP_PX, footRoom());

  return (
    <View testID="phone-home" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <If when={tab() === "chat"}>
        <View testID="phone-tab-view-chat" class="flex-1">
          <ConversationPane bottomInset={dockFoot} />
        </View>
      </If>
      <If when={tab() === "tasks"}>
        <View testID="phone-tab-view-tasks" class="flex-1">
          <PhoneTasks bottomInset={dockFoot()} />
        </View>
      </If>
      <If when={tab() === "tabs"}>
        <View testID="phone-tab-view-tabs" class="flex-1">
          <PhoneTabs bottomInset={dockFoot()} />
        </View>
      </If>
    </View>
  );
}
