import { signal, untracked, View } from "nsh";
import { ConversationPane } from "../../components/ConversationPane";
import { footRoom } from "../../lib/phone";
import { phoneRootTab } from "../../store/app-store";
import { phoneCanvasStyle } from "../../ui/surface-tokens";
import { PHONE_DOCK_GAP_PX, PHONE_DOCK_PX } from "./PhoneTabDock.mobile";
import { PhoneTabs } from "./PhoneTabs.mobile";
import { PhoneTasks } from "../tasks/PhoneTasks.mobile";

export function PhoneHome() {
  const tab = () => phoneRootTab();
  const tasksMounted = signal(untracked(phoneRootTab) === "tasks");
  const tabsMounted = signal(untracked(phoneRootTab) === "tabs");
  const dockFoot = () => PHONE_DOCK_PX + Math.max(PHONE_DOCK_GAP_PX, footRoom());

  const showTasks = () => {
    if (tab() === "tasks" && !untracked(tasksMounted)) queueMicrotask(() => tasksMounted.set(true));
    return tasksMounted() || tab() === "tasks";
  };
  const showTabs = () => {
    if (tab() === "tabs" && !untracked(tabsMounted)) queueMicrotask(() => tabsMounted.set(true));
    return tabsMounted() || tab() === "tabs";
  };

  return (
    <View testID="phone-home" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <View
        testID={tab() === "chat" ? "phone-tab-view-chat" : undefined}
        class="flex-1"
        style={{ display: tab() === "chat" ? "flex" : "none" }}
      >
        <ConversationPane bottomInset={dockFoot} />
      </View>
      <If when={showTasks()}>
        <View
          testID={tab() === "tasks" ? "phone-tab-view-tasks" : undefined}
          class="flex-1"
          style={{ display: tab() === "tasks" ? "flex" : "none" }}
        >
          <PhoneTasks bottomInset={dockFoot()} />
        </View>
      </If>
      <If when={showTabs()}>
        <View
          testID={tab() === "tabs" ? "phone-tab-view-tabs" : undefined}
          class="flex-1"
          style={{ display: tab() === "tabs" ? "flex" : "none" }}
        >
          <PhoneTabs bottomInset={dockFoot()} />
        </View>
      </If>
    </View>
  );
}
