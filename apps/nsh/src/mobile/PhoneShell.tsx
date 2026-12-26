import { Text, View, windowSize } from "nsh";
import { t } from "../i18n";
import { NavPage, NavStack } from "nsh/base";
import { AccountLoginSheet } from "../components/AccountLoginSheet";
import { ConnectionNotice } from "../components/ConnectionNotice";
import { ConversationPane } from "../components/ConversationPane";
import { RightTabBody } from "../components/RightPanel";
import { ConnectSheets } from "../components/ConnectSheets";
import { withLatinSpaces } from "../lib/task-standing";
import { closePhoneDrawer, phoneDrawerOpen, rightTabs, settingsOpen } from "../store/app-store";
import { PhoneBack, TopBar } from "../ui/top-bar";
import { PhoneDrawer } from "./PhoneDrawer";
import { PhoneHome } from "./PhoneHome";
import { PhoneMake } from "./PhoneMake";
import { PhoneSessionsSheet } from "./PhoneSessionsSheet";
import { PhoneTabDock } from "./PhoneTabDock";
import { followRoutes, followStore, goBack, phoneNav, type PhoneRoute } from "./phone-nav";
import { PhoneSettingsSection, PhoneSettingsSheet } from "./PhoneSettings";

const DRAWER_MAX_PX = 340;
const DRAWER_RATIO = 0.8;

function PanelPage(props: { tabId: string }) {
  const tab = () => rightTabs().find((t) => t.id === props.tabId);
  return (
    <View testID="right-panel" class="flex-1 bg-panel">
      <TopBar>
        <Text testID="phone-panel-title" class="min-w-0 flex-1 pl-3 text-[16px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
          {withLatinSpaces(tab()?.title ?? "")}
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
  const isRootRoute = () => phoneNav.routes().length === 1;
  const drawerVisible = () => phoneDrawerOpen() && isRootRoute();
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
      <If when={drawerVisible()}>
        <View
          testID="phone-drawer-backdrop"
          role="button"
          accessibilityLabel={t("phone.drawerClose")}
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
