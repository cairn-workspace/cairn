import { colorScheme, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { RIGHT_TAB_DEFS, RightTabBody } from "../../components/RightPanel";
import { t } from "../../i18n";
import type { RightPanelTab } from "../../api/types";
import { popupMenu } from "../../lib/popup-menu";
import { withLatinSpaces } from "../../lib/task-standing";
import {
  activateRightTab,
  activeTodos,
  activeRightTabId,
  addRightTab,
  closeRightTab,
  openPhoneDrawer,
  rightTabs,
  rightTabTitle,
} from "../../store/app-store";
import { GlassFill } from "../../ui/glass-fill";
import { Icon } from "../../ui/icons";
import { PhoneSheet } from "../../ui/phone-sheet";
import { GlassCircleButton } from "../../ui/primitives";
import { glassOverPage, phoneCanvasStyle, SURFACE_PRESETS } from "../../ui/surface-tokens";
import { TopBar } from "../../ui/top-bar";
import { openTaskMenu } from "../../ui/task-menu";
import { openPhoneMake } from "../../lib/phone-nav";

const BUTTON_PX = 44;

export function PhoneTabs(props: { bottomInset?: number }) {
  const dark = () => colorScheme() === "dark";
  const newTabOpen = signal(false);
  const tabs = () => rightTabs();
  const activeId = () => activeRightTabId();
  const activeTab = () => tabs().find((tab) => tab.id === activeId()) ?? tabs()[0] ?? null;
  const hairline = () => (dark() ? "#2C2C2E" : "#D1D1D6");
  const separator = () => (dark() ? "#38383A" : "#C6C6C8");
  const inactiveBg = () => (dark() ? "#1C1C1E" : "#E8E8ED");
  const groupCardBg = () => (dark() ? "#1C1C1E" : "#FFFFFF");
  const openTabMenu = (tab: RightPanelTab) => {
    const others = tabs().filter((item) => item.id !== tab.id);
    if (tab.kind === "task-thread" && tab.todoId) {
      const todo = activeTodos().find((item) => item.id === tab.todoId);
      if (todo) {
        popupMenu([
          { label: t("phone.closeTab"), onSelect: () => closeRightTab(tab.id) },
          ...(others.length > 0 ? [{ label: t("phone.closeOtherTabs"), onSelect: () => others.forEach((item) => closeRightTab(item.id)) }] : []),
          { type: "separator" },
          { label: t("ui.taskMenu.openDetails"), onSelect: () => openTaskMenu(todo) },
        ], { x: 0, y: 0 });
        return;
      }
    }
    popupMenu([
      { label: t("phone.closeTab"), onSelect: () => closeRightTab(tab.id) },
      ...(others.length > 0 ? [{ label: t("phone.closeOtherTabs"), onSelect: () => others.forEach((item) => closeRightTab(item.id)) }] : []),
    ], { x: 0, y: 0 });
  };

  return (
    <View testID="phone-tabs" class="flex-1 bg-background" style={phoneCanvasStyle()}>
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between px-1">
          <GlassCircleButton testID="phone-drawer-btn" icon="menu-lines" accessibilityLabel={t("phone.drawer")} size={BUTTON_PX} onPress={openPhoneDrawer} />
          <Text testID="phone-tabs-title" class="min-w-0 flex-1 px-2 text-center text-[17px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
            {t("phone.tabTabs")}
          </Text>
          <View class="flex-row items-center gap-1.5">
            <GlassCircleButton testID="nav-make" icon="sparkles" accessibilityLabel={t("phoneMake.title")} size={BUTTON_PX} onPress={openPhoneMake} />
            <GlassCircleButton testID="phone-tabs-add" icon="plus" accessibilityLabel={t("rightPanel.newTab")} size={BUTTON_PX} onPress={() => newTabOpen.set(true)} />
          </View>
        </View>
      </TopBar>

      <If when={tabs().length > 0}>
        <View testID="phone-tabs-strip" style={{ zIndex: 2, borderBottomWidth: 0.5, borderBottomColor: hairline() }} class="pb-2 pt-1">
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
                        : { minHeight: BUTTON_PX, borderRadius: 999, borderCurve: "continuous", backgroundColor: inactiveBg(), borderWidth: 0.5, borderColor: hairline() }
                    }
                    class="flex-row items-center"
                  >
                    <If when={active()}>
                      <GlassFill corner={999} />
                    </If>
                    <Button testID={`phone-tabs-close-${tab().kind}`} accessibilityLabel={t("phone.closeTab")} onPress={() => closeRightTab(tab().id)} style={{ width: BUTTON_PX, height: BUTTON_PX }} class="items-center justify-center rounded-full active:bg-foreground/[0.1]">
                      <Icon name="x" size={15} tone="muted" />
                    </Button>
                    <View role="button" testID={`phone-tabs-item-${tab().kind}`} accessibilityLabel={withLatinSpaces(rightTabTitle(tab()))} onPress={() => activateRightTab(tab().id)} onLongPress={() => openTabMenu(tab())} class="min-h-[44px] flex-row items-center pl-0 pr-4">
                      <Text class={`max-w-[140px] text-[14px] ${active() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
                        {withLatinSpaces(rightTabTitle(tab()))}
                      </Text>
                    </View>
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
                  <Button testID={`phone-tabs-quick-${def().id}`} accessibilityLabel={def().label} onPress={() => addRightTab(def().id)} style={{ ...SURFACE_PRESETS.pill, ...glassOverPage(), minHeight: BUTTON_PX }} class="flex-row items-center gap-2 px-4 active:opacity-80">
                    <Icon name={def().icon} size={16} tone="fg" />
                    <Text class="text-[14px] font-medium text-foreground">{def().label}</Text>
                  </Button>
                )}
              </Each>
            </View>
          </View>
        </If>
      </View>

      <PhoneSheet
        testID="phone-tabs-new-sheet"
        label={t("rightPanel.newTab")}
        open={newTabOpen()}
        surfaceClass={dark() ? "bg-black" : "bg-[#F2F2F7]"}
        onClose={() => newTabOpen.set(false)}
        header={
          <View class="flex-row items-center justify-between px-4 pb-3 pt-1">
            <Text class="text-[17px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {t("rightPanel.newTab")}
            </Text>
            <GlassCircleButton testID="phone-tabs-new-sheet-close" icon="x" accessibilityLabel={t("phoneSessions.close")} size={BUTTON_PX} onPress={() => newTabOpen.set(false)} />
          </View>
        }
      >
        <View class="mx-4 mb-2 overflow-hidden rounded-[16px]" style={{ borderCurve: "continuous", backgroundColor: groupCardBg() }}>
          <Each of={RIGHT_TAB_DEFS} key={(def) => def.id}>
            {(def, index) => (
              <>
                <If when={index() > 0}>
                  <View style={{ height: 0.5, marginLeft: 48, backgroundColor: separator() }} />
                </If>
                <Button
                  testID={`phone-tabs-new-option-${def().id}`}
                  accessibilityLabel={def().label}
                  onPress={() => {
                    newTabOpen.set(false);
                    addRightTab(def().id);
                  }}
                  class="min-h-[44px] flex-row items-center gap-3 px-4 active:bg-foreground/[0.08]"
                >
                  <Icon name={def().icon} size={18} tone="fg" />
                  <Text class="min-w-0 flex-1 text-[16px] text-foreground" style={{ numberOfLines: 1 }}>{def().label}</Text>
                  <Icon name="chevron-right" size={16} tone="muted" />
                </Button>
              </>
            )}
          </Each>
        </View>
      </PhoneSheet>
    </View>
  );
}
