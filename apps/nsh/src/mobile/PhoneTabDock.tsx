import { keyboardFrame, View } from "nsh";
import { Button } from "nsh/base";
import { focusComposer } from "../components/ConversationComposer";
import { t } from "../i18n";
import { footRoom } from "../lib/phone";
import { type PhoneRootTab, phoneRootTab, selectView } from "../store/app-store";
import { Icon } from "../ui/icons";
import { phoneTabDockPalette } from "../ui/surface-tokens";
import { selectPhoneRootTab } from "./phone-nav";

export const PHONE_DOCK_PX = 54;
export const PHONE_DOCK_GAP_PX = 12;

const TABS: readonly { id: PhoneRootTab; icon: "message" | "list-checks" | "file-text"; labelKey: "phone.tabChat" | "phone.tabTasks" | "phone.tabMake" }[] = [
  { id: "chat", icon: "message", labelKey: "phone.tabChat" },
  { id: "tasks", icon: "list-checks", labelKey: "phone.tabTasks" },
  { id: "make", icon: "file-text", labelKey: "phone.tabMake" },
];

export function PhoneTabDock() {
  const palette = () => phoneTabDockPalette();
  const askCoordinator = () => {
    selectView({ kind: "coordinator" });
    setTimeout(focusComposer, 400);
  };
  return (
    <If when={keyboardFrame().height === 0}>
      <View
        style={{
          position: "absolute",
          left: 16,
          right: 16,
          bottom: Math.max(PHONE_DOCK_GAP_PX, footRoom()),
        }}
        class="flex-row items-center gap-3"
      >
        <View
          testID="phone-tab-dock"
          style={{
            height: PHONE_DOCK_PX,
            borderRadius: 999,
            borderCurve: "continuous",
            backgroundColor: palette().dockBg,
            borderWidth: 0.5,
            borderColor: palette().dockBorder,
            padding: 4,
          }}
          class="flex-1 flex-row items-center gap-1"
        >
          <Each of={TABS} key={(item) => item.id}>
            {(item) => {
              const active = () => phoneRootTab() === item().id;
              return (
                <Button
                  testID={`phone-tab-${item().id}`}
                  selected={active()}
                  accessibilityLabel={t(item().labelKey)}
                  onPress={() => selectPhoneRootTab(item().id)}
                  style={{
                    height: 46,
                    borderRadius: 999,
                    borderCurve: "continuous",
                    backgroundColor: active() ? palette().activePillBg : "transparent",
                    borderWidth: active() ? 0.5 : 0,
                    borderColor: active() ? palette().activePillBorder : "transparent",
                  }}
                  class="flex-1 items-center justify-center"
                >
                  <Icon name={item().icon} size={20} tone={active() ? "fg" : "muted"} />
                </Button>
              );
            }}
          </Each>
        </View>
        <Button
          testID="phone-ask"
          accessibilityLabel={t("phone.askCoordinator")}
          onPress={askCoordinator}
          style={{
            width: 52,
            height: 52,
            borderRadius: 999,
            borderCurve: "continuous",
            backgroundColor: palette().composeBg,
            borderWidth: 0.5,
            borderColor: palette().composeBorder,
          }}
          class="items-center justify-center"
        >
          <Icon name="compose" size={20} tone="fg" />
        </Button>
      </View>
    </If>
  );
}
