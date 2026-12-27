import { colorScheme, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { RightPanelTabKind } from "../api/types";
import { RIGHT_TAB_DEFS, RightTabBody } from "../components/RightPanel";
import { t } from "../i18n";
import { withLatinSpaces } from "../lib/task-standing";
import {
  activateRightTab,
  activeRightTabId,
  addRightTab,
  closeRightTab,
  openNewTab,
  openPhoneDrawer,
  rightTabs,
} from "../store/app-store";
import { GlassFill } from "../ui/glass-fill";
import { Icon } from "../ui/icons";
import { GlassCircleButton } from "../ui/primitives";
import { glassOverPage, phoneCanvasStyle, SURFACE_PRESETS } from "../ui/surface-tokens";
import { TopBar } from "../ui/top-bar";
import { openPhoneMake } from "./phone-nav";

const BUTTON_PX = 44;

function tabIconName(kind: RightPanelTabKind): string {
  switch (kind) {
    case "tasks":
      return "layers";
    case "outputs":
      return "box";
    case "browser":
    case "app":
    case "output-preview":
      return "globe";
    case "computers":
    case "computer-live":
      return "monitor";
    case "mobile-live":
      return "smartphone";
    case "terminal":
      return "terminal";
    case "memory":
      return "sparkles";
    case "side-chat":
    case "task-thread":
      return "message";
    case "new-tab":
      return "plus";
  }
}

export function PhoneTabs(props: { bottomInset?: number }) {
  const dark = () => colorScheme() === "dark";
  const tabs = () => rightTabs();
  const activeId = () => activeRightTabId();
  const activeTab = () => tabs().find((tab) => tab.id === activeId()) ?? tabs()[0] ?? null;
  const hairline = () => (dark() ? "#2C2C2E" : "#D1D1D6");
  const inactiveBg = () => (dark() ? "#1C1C1E" : "#E8E8ED");

  return (
    <View testID="phone-tabs" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between px-1">
          <GlassCircleButton
            testID="phone-drawer-btn"
            icon="menu-lines"
            accessibilityLabel={t("phone.drawer")}
            size={BUTTON_PX}
            onPress={openPhoneDrawer}
          />
          <Text
            testID="phone-tabs-title"
            class="min-w-0 flex-1 px-2 text-center text-[17px] font-semibold text-foreground"
            style={{ numberOfLines: 1 }}
          >
            {t("phone.tabTabs")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <GlassCircleButton
              testID="nav-make"
              icon="sparkles"
              accessibilityLabel={t("phoneMake.title")}
              size={BUTTON_PX}
              onPress={openPhoneMake}
            />
            <GlassCircleButton
              testID="phone-tabs-add"
              icon="plus"
              accessibilityLabel={t("rightPanel.newTab")}
              size={BUTTON_PX}
              onPress={openNewTab}
            />
          </View>
        </View>
      </TopBar>

      <If when={tabs().length > 0}>
        <View
          testID="phone-tabs-strip"
          style={{ zIndex: 2, borderBottomWidth: 0.5, borderBottomColor: hairline() }}
          class="pb-2 pt-1"
        >
          <Scroll horizontal contentClass="flex-row items-center gap-1.5 px-2.5">
            <Each of={tabs()} key={(tab) => tab.id}>
              {(tab) => {
                const active = () => activeTab()?.id === tab().id;
                return (
                  <View
                    testID={`phone-tabs-pill-${tab().kind}`}
                    style={
                      active()
                        ? { ...SURFACE_PRESETS.pill, ...glassOverPage(), minHeight: BUTTON_PX }
                        : {
                            minHeight: BUTTON_PX,
                            borderRadius: 999,
                            borderCurve: "continuous",
                            backgroundColor: inactiveBg(),
                            borderWidth: 0.5,
                            borderColor: hairline(),
                          }
                    }
                    class="flex-row items-center"
                  >
                    <If when={active()}>
                      <GlassFill corner={999} />
                    </If>
                    <Button
                      testID={`phone-tabs-item-${tab().kind}`}
                      selected={active()}
                      accessibilityLabel={withLatinSpaces(tab().title)}
                      onPress={() => activateRightTab(tab().id)}
                      class="min-h-[44px] flex-row items-center gap-1.5 pl-3 pr-0"
                    >
                      <Icon name={tabIconName(tab().kind)} size={16} tone={active() ? "fg" : "muted"} />
                      <Text
                        class={`max-w-[140px] text-[14px] ${
                          active() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"
                        }`}
                        style={{ numberOfLines: 1 }}
                      >
                        {withLatinSpaces(tab().title)}
                      </Text>
                    </Button>
                    <Button
                      testID={`phone-tabs-close-${tab().kind}`}
                      accessibilityLabel={t("phone.closeTab")}
                      onPress={() => closeRightTab(tab().id)}
                      style={{ width: BUTTON_PX, height: BUTTON_PX }}
                      class="items-center justify-center rounded-full active:bg-foreground/[0.1]"
                    >
                      <Icon name="x" size={15} tone="muted" />
                    </Button>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </If>

      <View class="min-h-0 flex-1 overflow-hidden" style={{ paddingBottom: props.bottomInset ?? 0 }}>
        <If when={activeTab() !== null}>
          <Each of={activeTab() ? [activeTab()!] : []} key={(tab) => tab.id}>
            {(shown) => <RightTabBody tab={shown()} />}
          </Each>
        </If>
        <If when={activeTab() === null}>
          <View testID="phone-tabs-empty" class="flex-1 items-center justify-center gap-4 px-6">
            <View class="items-center gap-2">
              <Icon name="layers" size={24} tone="muted" />
              <Text class="text-[15px] font-medium text-muted-foreground">{t("phone.tabsEmpty")}</Text>
            </View>
            <View class="w-full max-w-[320px] flex-row flex-wrap justify-center gap-2">
              <Each of={RIGHT_TAB_DEFS} key={(def) => def.id}>
                {(def) => (
                  <Button
                    testID={`phone-tabs-quick-${def().id}`}
                    accessibilityLabel={def().label}
                    onPress={() => addRightTab(def().id)}
                    style={{ ...SURFACE_PRESETS.pill, ...glassOverPage(), minHeight: BUTTON_PX }}
                    class="flex-row items-center gap-2 px-4 active:opacity-80"
                  >
                    <Icon name={def().icon} size={16} tone="fg" />
                    <Text class="text-[14px] font-medium text-foreground">{def().label}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
