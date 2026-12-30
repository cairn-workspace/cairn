import { Text, View, windowSize } from "nsh";
import { t } from "../../i18n";
import { NavPage, NavStack } from "nsh/base";
import { AccountLoginSheet } from "../../components/AccountLoginSheet";
import { ConnectionNotice } from "../../components/ConnectionNotice";
import { ConversationPane } from "../../components/ConversationPane";
import { RightTabBody } from "../../components/RightPanel";
import { ConnectSheets } from "../../components/ConnectSheets";
import { barTop, footRoom } from "../../lib/phone";
import { withLatinSpaces } from "../../lib/task-standing";
import { closePhoneDrawer, openPhoneDrawer, phoneDrawerOpen, rightTabs, rightTabTitle, settingsOpen } from "../../store/app-store";
import { canArbitrateDrawerEdgeGesture, decideDrawerEdgeGesture, DRAWER_EDGE_ZONE_PX } from "../../lib/phone-bridge";
import { PhoneBack, TopBar } from "../../ui/top-bar";
import { PhoneDrawer } from "./PhoneDrawer.mobile";
import { PhoneHome } from "./PhoneHome.mobile";
import { PhoneMake } from "../tasks/PhoneMake.mobile";
import { PhoneSessionsSheet } from "./PhoneSessionsSheet.mobile";
import { PhoneTabDock } from "./PhoneTabDock.mobile";
import { followRoutes, followStore, goBack, phoneNav, type PhoneRoute } from "../../lib/phone-nav";
import { PhoneSettingsSection, PhoneSettingsSheet } from "../settings/PhoneSettings.mobile";

const DRAWER_MAX_PX = 340;
const DRAWER_RATIO = 0.8;

function PanelPage(props: { tabId: string }) {
  const tab = () => rightTabs().find((t) => t.id === props.tabId);
  const title = () => {
    const open = tab();
    return open ? rightTabTitle(open) : "";
  };
  return (
    <View testID="right-panel" class="flex-1 bg-panel">
      <TopBar>
        <Text testID="phone-panel-title" class="min-w-0 flex-1 pl-3 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {withLatinSpaces(title())}
        </Text>
      </TopBar>
      <Each of={tab() ? [tab()!] : []} key={(t) => t.id}>
        {(shown) => <RightTabBody tab={shown()} />}
      </Each>
    </View>
  );
}

function Page(props: { route: PhoneRoute }) {
  const route = props.route;
  if (route.name === "home") {
    return (
      <>
        <PhoneHome />
        <ConnectionNotice />
        <PhoneTabDock />
      </>
    );
  }
  if (route.name === "make") return <PhoneMake />;
  if (route.name === "conversation") return <ConversationPane />;
  if (route.name === "panel") return <PanelPage tabId={route.tabId} />;
  return <PhoneSettingsSection section={route.section} />;
}

export function PhoneShell() {
  followStore();
  const onSettingsSection = () => phoneNav.routes().some((route) => route.name === "settings-section");
  const stackDepth = () => phoneNav.routes().length;
  const isRootRoute = () => stackDepth() === 1;
  const drawerVisible = () => phoneDrawerOpen() && isRootRoute();
  const edgeGestureEnabled = () => canArbitrateDrawerEdgeGesture(stackDepth(), phoneDrawerOpen());
  let edgeStart: { x: number; y: number } | null = null;
  let backdropStart: { x: number; y: number } | null = null;
  const screenWidth = () => windowSize().width;
  const drawerWidth = () => Math.min(DRAWER_MAX_PX, Math.round(screenWidth() * DRAWER_RATIO));
  return (
    <View class="relative flex-1 overflow-hidden">
      <If when={drawerVisible()}>
        <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: drawerWidth() }}>
          <PhoneDrawer width={drawerWidth()} />
        </View>
      </If>
      <View
        class="h-full flex-1"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: drawerVisible() ? drawerWidth() : 0,
          width: screenWidth(),
        }}
      >
        <NavStack state={phoneNav} class="flex-1" onChange={(e) => followRoutes(e.routes)}>
          {(route) => (
            <NavPage headerVisible={false}>
              <PhoneBack.Provider value={route.name === "home" || route.name === "make" ? null : { label: t("phone.back"), go: goBack }}>
                <View class="flex-1" style={{ paddingBottom: "env(keyboard-inset-height)" }}>
                  <Page route={route} />
                </View>
              </PhoneBack.Provider>
            </NavPage>
          )}
        </NavStack>
      </View>
      <If when={edgeGestureEnabled()}>
        <View
          testID="phone-drawer-edge-strip"
          role="button"
          accessibilityLabel={t("phone.drawer")}
          onMouseMove={(e) => {
            if (!e.pressedButton) { edgeStart = null; return; }
            if (!edgeStart) { edgeStart = { x: e.position.x, y: e.position.y }; return; }
            const d = decideDrawerEdgeGesture({ stackDepth: stackDepth(), drawerOpen: phoneDrawerOpen(), startX: edgeStart.x, deltaX: e.position.x - edgeStart.x, deltaY: e.position.y - edgeStart.y });
            if (d === "open-drawer") { edgeStart = null; openPhoneDrawer(); }
          }}
          onMouseUp={() => { edgeStart = null; }}
          onPress={() => { if (canArbitrateDrawerEdgeGesture(stackDepth(), phoneDrawerOpen())) openPhoneDrawer(); }}
          style={{ position: "absolute", left: 0, top: barTop() + 52, bottom: Math.max(96, footRoom() + 72), width: DRAWER_EDGE_ZONE_PX }}
        />
      </If>
      <If when={drawerVisible()}>
        <View
          testID="phone-drawer-backdrop"
          role="button"
          accessibilityLabel={t("phone.drawerClose")}
          onMouseMove={(e) => {
            if (!e.pressedButton) { backdropStart = null; return; }
            if (!backdropStart) { backdropStart = { x: e.position.x, y: e.position.y }; return; }
            const d = decideDrawerEdgeGesture({ stackDepth: stackDepth(), drawerOpen: phoneDrawerOpen(), startX: backdropStart.x, deltaX: e.position.x - backdropStart.x, deltaY: e.position.y - backdropStart.y });
            if (d === "close-drawer") { backdropStart = null; closePhoneDrawer(); }
          }}
          onMouseUp={() => { backdropStart = null; }}
          onPress={closePhoneDrawer}
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: drawerWidth(),
            right: 0,
            backgroundColor: "rgba(0, 0, 0, 0.52)",
          }}
        />
      </If>
      <PhoneSettingsSheet open={settingsOpen() && !onSettingsSection()} onClose={() => settingsOpen.set(false)} />
      <PhoneSessionsSheet />
      <ConnectSheets />
      <AccountLoginSheet window="settings" />
    </View>
  );
}
