import { keyboardFrame, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { footRoom } from "../../lib/phone";
import { bootstrapData, type PhoneRootTab, phoneRootTab, sessionsSheetOpen } from "../../store/app-store";
import { GlassFill } from "../../ui/glass-fill";
import { Icon, MachineMark, machineIconName } from "../../ui/icons";
import { FILL, glassOverPage, SURFACE_PRESETS, surfaceShellClass } from "../../ui/surface-tokens";
import { selectPhoneRootTab } from "../../lib/phone-nav";

export const PHONE_DOCK_PX = 54;
export const PHONE_DOCK_GAP_PX = 12;

const TABS: readonly { id: PhoneRootTab; icon: "message" | "list-checks" | "layers"; labelKey: "phone.tabChat" | "phone.tabTasks" | "phone.tabTabs" }[] = [
  { id: "chat", icon: "message", labelKey: "phone.tabChat" },
  { id: "tasks", icon: "list-checks", labelKey: "phone.tabTasks" },
  { id: "tabs", icon: "layers", labelKey: "phone.tabTabs" },
];

export function PhoneTabDock() {
  const primaryMachine = () => bootstrapData()?.machines?.find((m) => m.online) ?? bootstrapData()?.machines?.[0] ?? null;
  return (
    <If when={keyboardFrame().height === 0}>
      <View
        style={{
          position: "absolute",
          left: 16,
          right: 16,
          bottom: Math.max(PHONE_DOCK_GAP_PX, footRoom()),
        }}
        class="flex-row items-center gap-2.5"
      >
        <View
          testID="phone-tab-dock"
          style={{
            ...SURFACE_PRESETS.capsule,
            ...glassOverPage(),
            height: PHONE_DOCK_PX,
            padding: 4,
          }}
          class={`flex-1 flex-row items-center gap-1 ${surfaceShellClass("capsule")}`}
        >
          <GlassFill corner={999} />
          <Each of={TABS} key={(item) => item.id}>
            {(item) => {
              const active = () => phoneRootTab() === item().id;
              return (
                <Button
                  testID={`phone-tab-${item().id}`}
                  selected={active()}
                  accessibilityLabel={t(item().labelKey)}
                  onPress={() => selectPhoneRootTab(item().id)}
                  style={{ height: 46, borderRadius: 999, borderCurve: "continuous" }}
                  class={`flex-1 items-center justify-center ${active() ? FILL.selected : "active:bg-foreground/[0.08]"}`}
                >
                  <Icon name={item().icon} size={20} tone={active() ? "fg" : "muted"} />
                </Button>
              );
            }}
          </Each>
        </View>
        <Button
          testID="phone-sessions"
          accessibilityLabel={t("phoneSessions.title")}
          onPress={() => sessionsSheetOpen.set(true)}
          style={{
            ...SURFACE_PRESETS.capsule,
            ...glassOverPage(),
            width: PHONE_DOCK_PX,
            height: PHONE_DOCK_PX,
          }}
          class={`group shrink-0 items-center justify-center ${surfaceShellClass("capsule")}`}
        >
          <GlassFill corner={999} pressable />
          <View testID="phone-sessions-machine-mark" class="items-center justify-center">
            <If when={primaryMachine() !== null} else={<Icon name={machineIconName(null)} size={20} tone="fg" />}>
              <MachineMark machine={primaryMachine()} size={22} />
            </If>
          </View>
        </Button>
      </View>
    </If>
  );
}
